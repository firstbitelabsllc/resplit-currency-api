const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const {
  compareWorkerReleaseInputs,
  isCommitSha,
  isWorkerDeploymentInput,
} = require('../scripts/worker-release-inputs')
const {
  decideWorkerRelease,
  fetchDeployedWorkerRelease,
} = require('../scripts/worker-release-needed')
const {
  decidePublication,
  isDeployedReleaseEquivalent,
  isWorkerReleaseEquivalent,
} = require('../scripts/publish-needed')

const REPO_ROOT = path.resolve(__dirname, '..')
const VALID_SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const VALID_SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function withStubbedFetch(stub, fn) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = stub
  try {
    return await fn()
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('buildFxHistoryResponse deduplicates and sorts unsorted manifest availableDates', async () => {
  const { buildFxHistoryResponse } = await import('../worker/src/fx-contract.mjs')

  const response = await buildFxHistoryResponse({
    from: 'USD',
    to: 'JPY',
    start: '2026-02-20',
    end: '2026-02-23',
    baseUrl: 'https://example-assets.dev',
    fetchImpl: async (input) => {
      const url = String(input)
      if (url.endsWith('/archive-manifest.min.json')) {
        return makeJsonResponse({
          generatedAt: '2026-02-23T00:00:00Z',
          base: 'eur',
          earliestDate: '2026-02-20',
          latestDate: '2026-02-23',
          availableDates: ['2026-02-23', '2026-02-20', '2026-02-23', '2026-02-21'],
          gapCount: 1,
          supportedCurrencies: ['eur', 'usd', 'jpy'],
        })
      }
      if (url.endsWith('/archive-years/2026.min.json')) {
        return makeJsonResponse({
          year: '2026',
          base: 'eur',
          snapshots: [
            { date: '2026-02-20', base: 'eur', rates: { usd: 1.0, jpy: 150.0 } },
            { date: '2026-02-21', base: 'eur', rates: { usd: 1.0, jpy: 151.0 } },
            { date: '2026-02-23', base: 'eur', rates: { usd: 1.0, jpy: 153.0 } },
          ],
        })
      }
      throw new Error(`Unexpected URL: ${url}`)
    },
  })

  assert.deepEqual(
    response.points.map((point) => point.date),
    ['2026-02-20', '2026-02-21', '2026-02-23']
  )
  assert.equal(response.coverage.requestedDays, 4)
  assert.equal(response.coverage.availableDays, 3)
  assert.equal(response.coverage.missingDayCount, 1)
  assert.deepEqual(response.coverage.returnedRange, {
    start: '2026-02-20',
    end: '2026-02-23',
  })
  assert.equal(response.coverage.archiveGapCount, 1)
})

test('worker coverage route treats whitespace-only days param as default 30-day window', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')

  const dates = []
  let cursor = new Date('2026-02-23T00:00:00Z')
  const end = new Date('2026-03-24T00:00:00Z')
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10))
    cursor = new Date(cursor.getTime() + 86_400_000)
  }

  await withStubbedFetch(async (input) => {
    const url = String(input)
    if (url.endsWith('/archive-manifest.min.json')) {
      return makeJsonResponse({
        generatedAt: '2026-03-24T00:00:00Z',
        base: 'eur',
        earliestDate: dates[0],
        latestDate: dates.at(-1),
        availableDates: dates,
        gapCount: 0,
        supportedCurrencies: ['aed', 'eur', 'usd'],
      })
    }
    if (url.endsWith('/archive-years/2026.min.json')) {
      return makeJsonResponse({
        year: '2026',
        base: 'eur',
        snapshots: dates.map((date) => ({
          date,
          base: 'eur',
          rates: { aed: 4.0, usd: 1.08 },
        })),
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }, async () => {
    const response = await handleRequest(
      new Request('https://example.workers.dev/coverage?from=AED&to=USD&anchorDate=2026-03-24&days=%20%20', {
        headers: { 'x-request-id': 'req-coverage-ws-days' },
      }),
      { ASSET_BASE_URL: 'https://example-assets.dev' }
    )

    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.requestedDays, 30)
    assert.equal(body.historyCoverage.availableDays, 30)
  })
})

test('isAuthorizedCronRequest rejects missing, mismatched, and different-length bearer secrets', async () => {
  const { isAuthorizedCronRequest } = await import('../worker/src/fx-canary.mjs')

  assert.equal(isAuthorizedCronRequest(new Request('https://fx.resplit.app/cron/fx-canary'), {}), false)
  assert.equal(
    isAuthorizedCronRequest(new Request('https://fx.resplit.app/cron/fx-canary'), { CRON_SECRET: 'secret-123' }),
    false
  )
  assert.equal(
    isAuthorizedCronRequest(
      new Request('https://fx.resplit.app/cron/fx-canary', {
        headers: { authorization: 'Bearer secret-12' },
      }),
      { CRON_SECRET: 'secret-123' }
    ),
    false
  )
  assert.equal(
    isAuthorizedCronRequest(
      new Request('https://fx.resplit.app/cron/fx-canary', {
        headers: { authorization: 'Bearer secret-124' },
      }),
      { CRON_SECRET: 'secret-123' }
    ),
    false
  )
  assert.equal(
    isAuthorizedCronRequest(
      new Request('https://fx.resplit.app/cron/fx-canary', {
        headers: { authorization: 'Token secret-123' },
      }),
      { CRON_SECRET: 'secret-123' }
    ),
    false
  )
  assert.equal(
    isAuthorizedCronRequest(
      new Request('https://fx.resplit.app/cron/fx-canary', {
        headers: { authorization: 'Bearer secret-123' },
      }),
      { CRON_SECRET: 'secret-123' }
    ),
    true
  )
})

test('date-utils validates leap years and rejects impossible calendar dates', async () => {
  const { normalizeISODate, dateDaysBefore } = await import('../worker/src/date-utils.mjs')

  assert.equal(normalizeISODate('2024-02-29'), '2024-02-29')
  assert.equal(dateDaysBefore('2024-03-01', 1), '2024-02-29')
  assert.equal(dateDaysBefore('2026-03-01', 1), '2026-02-28')
  assert.throws(() => normalizeISODate('2026-02-29'), /Invalid date/)
  assert.throws(() => normalizeISODate('2026-13-01', 'anchorDate'), /Invalid anchorDate/)
  assert.throws(() => normalizeISODate('2026-2-01'), /Invalid date/)
})

test('request-id enforces 96-char ceiling and trace-id precedence', async () => {
  const { isValidCorrelationId, resolveRequestId } = await import('../worker/src/request-id.mjs')

  assert.equal(isValidCorrelationId('a'.repeat(96)), true)
  assert.equal(isValidCorrelationId('a'.repeat(97)), false)
  assert.equal(isValidCorrelationId('ok_id-1:2.3'), true)
  assert.equal(isValidCorrelationId('bad/id'), false)
  assert.equal(isValidCorrelationId(''), false)

  const req = new Request('https://fx.resplit.app/health', {
    headers: {
      'x-request-id': 'req-id',
      'x-resplit-trace-id': '  trace-id  ',
    },
  })
  assert.equal(resolveRequestId(req), 'trace-id')
})

test('worker-release-inputs classifies worker deployment paths and compares git diffs safely', () => {
  assert.equal(isCommitSha(VALID_SHA_A), true)
  assert.equal(isCommitSha('not-a-sha'), false)
  assert.equal(isWorkerDeploymentInput('worker/src/index.mjs'), true)
  assert.equal(isWorkerDeploymentInput('wrangler.jsonc'), true)
  assert.equal(isWorkerDeploymentInput('README.md'), false)
  assert.equal(isWorkerDeploymentInput('snapshot-archive/2026-10-17.json'), false)

  assert.equal(
    compareWorkerReleaseInputs({ deployedRelease: 'short', currentRelease: VALID_SHA_A }).reason,
    'release_invalid'
  )
  assert.equal(
    compareWorkerReleaseInputs({ deployedRelease: VALID_SHA_A, currentRelease: VALID_SHA_A }).reason,
    'release_exact'
  )

  const unchanged = compareWorkerReleaseInputs({
    deployedRelease: VALID_SHA_A,
    currentRelease: VALID_SHA_B,
    execFile: (_cmd, args) => {
      if (args[0] === 'merge-base') return ''
      return 'README.md\0snapshot-archive/2026-10-17.json\0'
    },
  })
  assert.equal(unchanged.equivalent, true)
  assert.equal(unchanged.reason, 'worker_inputs_unchanged')

  const changed = compareWorkerReleaseInputs({
    deployedRelease: VALID_SHA_A,
    currentRelease: VALID_SHA_B,
    execFile: (_cmd, args) => {
      if (args[0] === 'merge-base') return ''
      return 'README.md\0worker/src/fx-canary.mjs\0'
    },
  })
  assert.equal(changed.equivalent, false)
  assert.equal(changed.reason, 'worker_inputs_changed')
  assert.deepEqual(changed.workerInputPaths, ['worker/src/fx-canary.mjs'])
})

test('worker-release-needed fails closed on force flags, invalid release, and health failures', async () => {
  assert.deepEqual(
    await decideWorkerRelease({ forcePublish: 'true', currentRelease: VALID_SHA_A }),
    { workerReleaseRequired: true, reason: 'force_publish' }
  )
  assert.deepEqual(
    await decideWorkerRelease({ forceWorkerRelease: true, currentRelease: VALID_SHA_A }),
    { workerReleaseRequired: true, reason: 'force_worker_release' }
  )
  assert.deepEqual(
    await decideWorkerRelease({ currentRelease: 'bad' }),
    { workerReleaseRequired: true, reason: 'current_release_invalid' }
  )

  const unavailable = await decideWorkerRelease({
    currentRelease: VALID_SHA_A,
    fetchWorkerRelease: async () => {
      throw new Error('503 upstream\nretry later')
    },
  })
  assert.equal(unavailable.workerReleaseRequired, true)
  assert.equal(unavailable.reason, 'worker_health_unavailable')
  assert.equal(unavailable.detail, '503 upstream retry later')

  const skip = await decideWorkerRelease({
    currentRelease: VALID_SHA_B,
    fetchWorkerRelease: async () => VALID_SHA_A,
    compareInputs: () => ({ equivalent: true, reason: 'worker_inputs_unchanged' }),
  })
  assert.deepEqual(skip, { workerReleaseRequired: false, reason: 'worker_inputs_unchanged' })

  await assert.rejects(
    () => fetchDeployedWorkerRelease({ fetchJson: async () => ({ ok: true, service: 'other', release: VALID_SHA_A }) }),
    /Worker health release is invalid/
  )
})

test('publish-needed verifies bot archive-only equivalence and fails closed on mismatch', async () => {
  assert.equal(
    isDeployedReleaseEquivalent({
      deployedRelease: VALID_SHA_A,
      currentRelease: VALID_SHA_B,
      expectedDate: '2026-10-17',
      readCommit: () => ({
        hash: VALID_SHA_B,
        parents: [VALID_SHA_A],
        authorName: 'github-actions[bot]',
        authorEmail: 'github-actions[bot]@users.noreply.github.com',
        committerName: 'github-actions[bot]',
        committerEmail: 'github-actions[bot]@users.noreply.github.com',
        subject: 'chore: archive daily snapshot 2026-10-17',
        changedPaths: ['snapshot-archive/2026-10-17.json'],
      }),
    }),
    true
  )

  // Non-archive file inside an archive-looking commit must be rejected.
  assert.equal(
    isDeployedReleaseEquivalent({
      deployedRelease: VALID_SHA_A,
      currentRelease: VALID_SHA_B,
      expectedDate: '2026-10-17',
      readCommit: () => ({
        hash: VALID_SHA_B,
        parents: [VALID_SHA_A],
        authorName: 'github-actions[bot]',
        authorEmail: 'github-actions[bot]@users.noreply.github.com',
        committerName: 'github-actions[bot]',
        committerEmail: 'github-actions[bot]@users.noreply.github.com',
        subject: 'chore: archive daily snapshot 2026-10-17',
        changedPaths: ['snapshot-archive/2026-10-17.json', 'worker/src/index.mjs'],
      }),
    }),
    false
  )

  assert.equal(
    isWorkerReleaseEquivalent({
      deployedRelease: VALID_SHA_A,
      currentRelease: VALID_SHA_B,
      expectedDate: '2026-10-17',
      readCommit: () => { throw new Error('not an archive commit') },
      compareInputs: () => ({ equivalent: true }),
    }),
    true
  )

  const verifiedSkip = await decidePublication({
    archiveChanged: 'false',
    forcePublish: 'false',
    expectedDate: '2026-10-17',
    currentRelease: VALID_SHA_A,
    verifyDeployment: async () => ({ workerHealth: { release: VALID_SHA_A } }),
    releaseEquivalent: () => true,
  })
  assert.deepEqual(verifiedSkip, { publishRequired: false, reason: 'verified_current' })

  const mismatch = await decidePublication({
    archiveChanged: 'false',
    forcePublish: 'false',
    expectedDate: '2026-10-17',
    currentRelease: VALID_SHA_B,
    verifyDeployment: async () => ({ workerHealth: { release: VALID_SHA_A } }),
    releaseEquivalent: () => false,
  })
  assert.equal(mismatch.publishRequired, true)
  assert.equal(mismatch.reason, 'worker_release_mismatch')
})

test('worker-secret-continuity CLI checks required secrets and fails closed on bad input', () => {
  const scriptPath = path.join(REPO_ROOT, 'scripts/worker-secret-continuity.js')

  const ok = spawnSync(process.execPath, [scriptPath, 'CRON_SECRET', 'SENTRY_DSN'], {
    input: JSON.stringify([
      { name: 'CRON_SECRET', type: 'secret_text' },
      { name: 'SENTRY_DSN', type: 'secret_text' },
    ]),
    encoding: 'utf8',
  })
  assert.equal(ok.status, 0)
  assert.match(ok.stdout, /continuity preserved: CRON_SECRET, SENTRY_DSN/)

  const missing = spawnSync(process.execPath, [scriptPath, 'CRON_SECRET', 'SENTRY_DSN'], {
    input: JSON.stringify([{ name: 'CRON_SECRET', type: 'secret_text' }]),
    encoding: 'utf8',
  })
  assert.equal(missing.status, 1)
  assert.match(missing.stderr, /required Worker secret is absent: SENTRY_DSN/)

  const badJson = spawnSync(process.execPath, [scriptPath, 'CRON_SECRET'], {
    input: '{not-json',
    encoding: 'utf8',
  })
  assert.equal(badJson.status, 1)

  const duplicateArg = spawnSync(process.execPath, [scriptPath, 'CRON_SECRET', 'CRON_SECRET'], {
    input: '[]',
    encoding: 'utf8',
  })
  assert.equal(duplicateArg.status, 2)
})
