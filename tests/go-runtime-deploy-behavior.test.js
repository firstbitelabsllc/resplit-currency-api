const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const repoRoot = path.join(__dirname, '..')
const fxScript = path.join(repoRoot, 'bootstrap', 'update-fx-publish-image.sh')
const project = 'test-project'
const region = 'us-central1'
const repo = 'resplit-fx'
const fxPrefix = `${region}-docker.pkg.dev/${project}/${repo}/fx-publish@sha256:`

// The canonical FX update rail also writes the Grafana OTLP runtime contract.
// Tests pin the telemetry inputs so the fake job state is hermetic instead of
// depending on the script's production defaults.
const fxTelemetryInput = {
  OTLP_ENDPOINT: 'https://otlp-gateway.test/otlp',
  OTEL_SERVICE_NAME: 'fx-publish',
  OTEL_HEADERS_SECRET: 'grafana-otlp-auth-header',
}
const fxJobEnv = {
  IMAGE: `${fxPrefix}${'b'.repeat(64)}`,
  JOB: 'fx-publish',
  ...fxTelemetryInput,
}
const expectedFxTelemetryEnv = {
  OTEL_EXPORTER_OTLP_ENDPOINT: fxTelemetryInput.OTLP_ENDPOINT,
  OTEL_SERVICE_NAME: fxTelemetryInput.OTEL_SERVICE_NAME,
  OTEL_EXPORTER_OTLP_PROTOCOL: 'http/protobuf',
}
const expectedFxStateEnv = { SAFE: '1', ...expectedFxTelemetryEnv }
const expectedFxTelemetrySecrets = {
  OTEL_EXPORTER_OTLP_HEADERS: { name: fxTelemetryInput.OTEL_HEADERS_SECRET, key: 'latest' },
}

function writeExecutable(file, source) {
  // The fake CLI exits explicitly. Flush its pipe output synchronously so
  // larger manifest/service JSON is not truncated by process.exit().
  fs.writeFileSync(file, source.replaceAll('process.stdout.write(', 'fs.writeSync(1, '), { mode: 0o755 })
}

function makeHarness(scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'resplit-fx-deploy-'))
  const bin = path.join(root, 'bin')
  fs.mkdirSync(bin)
  const stateFile = path.join(root, 'state.json')
  const initial = {
    scenario,
    image: `${fxPrefix}${'a'.repeat(64)}`,
    drift: false,
    describeCount: 0,
    env: { SAFE: '1' },
    secrets: {},
    events: [],
  }
  fs.writeFileSync(stateFile, JSON.stringify(initial))
  writeExecutable(path.join(bin, 'gcloud'), fakeGcloudSource())
  writeExecutable(path.join(bin, 'curl'), fakeCurlSource())
  return { root, bin, stateFile }
}

function runScript(script, harness, extraEnv) {
  return spawnSync('bash', [script], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${harness.bin}:${process.env.PATH}`,
      FAKE_STATE: harness.stateFile,
      PROJECT: project,
      REGION: region,
      REPO: repo,
      GCLOUD: 'gcloud',
      ...extraEnv,
    },
  })
}

function readState(harness) {
  return JSON.parse(fs.readFileSync(harness.stateFile, 'utf8'))
}

for (const scenario of ['contract_fail', 'readback_mismatch']) {
  test(`FX ${scenario} restores the last completed digest and the whole non-image contract`, (t) => {
    const harness = makeHarness(scenario)
    t.after(() => fs.rmSync(harness.root, { recursive: true, force: true }))
    const result = runScript(fxScript, harness, fxJobEnv)
    assert.notEqual(result.status, 0, result.stdout + result.stderr)
    const state = readState(harness)
    assert.equal(state.image, `${fxPrefix}${'a'.repeat(64)}`)
    assert.equal(state.drift, false)
    assert.deepEqual(state.events, ['update-target', 'rollback-image'])
    // Rollback restores the digest only: telemetry is deliberately outside the
    // compared contract, so the applied variables survive the restore.
    assert.deepEqual(state.env, expectedFxStateEnv)
    assert.deepEqual(state.secrets, expectedFxTelemetrySecrets)
  })
}

test('FX success applies the telemetry contract and never executes the dormant job', (t) => {
  const harness = makeHarness('success')
  t.after(() => fs.rmSync(harness.root, { recursive: true, force: true }))
  const result = runScript(fxScript, harness, fxJobEnv)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const state = readState(harness)
  assert.equal(state.image, `${fxPrefix}${'b'.repeat(64)}`)
  assert.equal(state.drift, false)
  assert.deepEqual(state.events, ['update-target'])
  assert.deepEqual(state.env, expectedFxStateEnv)
  assert.deepEqual(state.secrets, expectedFxTelemetrySecrets)
})

test('FX accepts the exact linux/amd64 child of a reviewed OCI index', (t) => {
  const harness = makeHarness('manifest_index_success')
  t.after(() => fs.rmSync(harness.root, { recursive: true, force: true }))
  const result = runScript(fxScript, harness, fxJobEnv)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  const state = readState(harness)
  assert.equal(state.image, `${fxPrefix}${'c'.repeat(64)}`)
  assert.equal(state.drift, false)
  assert.deepEqual(state.events, ['update-target'])
  assert.deepEqual(state.env, expectedFxStateEnv)
  assert.deepEqual(state.secrets, expectedFxTelemetrySecrets)
})

test('FX rolls back when the job readback is missing a telemetry variable', (t) => {
  const harness = makeHarness('telemetry_drop')
  t.after(() => fs.rmSync(harness.root, { recursive: true, force: true }))
  const result = runScript(fxScript, harness, fxJobEnv)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  const state = readState(harness)
  assert.equal(state.image, `${fxPrefix}${'a'.repeat(64)}`)
  assert.deepEqual(state.events, ['update-target', 'rollback-image'])
  assert.deepEqual(state.secrets, {}, 'the dropped OTLP header binding must not be reported as applied')
})

test('FX rejects an ambiguous OCI index before mutating the dormant job', (t) => {
  const harness = makeHarness('manifest_index_ambiguous')
  t.after(() => fs.rmSync(harness.root, { recursive: true, force: true }))
  const result = runScript(fxScript, harness, fxJobEnv)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  const state = readState(harness)
  assert.equal(state.image, `${fxPrefix}${'a'.repeat(64)}`)
  assert.equal(state.drift, false)
  assert.deepEqual(state.events, [])
  assert.deepEqual(state.env, { SAFE: '1' })
  assert.deepEqual(state.secrets, {})
})

test('FX rejects a parseable manifest delivered by a failed registry transport', (t) => {
  const harness = makeHarness('manifest_transport_fail')
  t.after(() => fs.rmSync(harness.root, { recursive: true, force: true }))
  const result = runScript(fxScript, harness, fxJobEnv)
  assert.notEqual(result.status, 0, result.stdout + result.stderr)
  const state = readState(harness)
  assert.equal(state.image, `${fxPrefix}${'a'.repeat(64)}`)
  assert.equal(state.drift, false)
  assert.deepEqual(state.events, [])
  assert.deepEqual(state.env, { SAFE: '1' })
  assert.deepEqual(state.secrets, {})
})

function fakeGcloudSource() {
  return `#!/usr/bin/env node
const fs = require('node:fs')
const stateFile = process.env.FAKE_STATE
const args = process.argv.slice(2)
let state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))
const arg = prefix => args.find(value => value.startsWith(prefix))
const output = value => process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))

if (args[0] === 'auth' && args[1] === 'print-access-token') {
  output('fake-artifact-registry-token')
  process.exit(0)
}

const jobJson = () => {
  state.describeCount += 1
  let reportedImage = state.image
  if (state.scenario === 'readback_mismatch' && state.events.includes('update-target') &&
      !state.events.includes('rollback-image') && state.describeCount === 2) {
    reportedImage = 'us-central1-docker.pkg.dev/test-project/resplit-fx/fx-publish@sha256:' + 'c'.repeat(64)
  }
  // Cloud Run keeps every previously applied env var and secret binding on the
  // job; --update-env-vars/--update-secrets only add or overwrite entries.
  const env = []
  for (const [name, value] of Object.entries(state.env)) {
    env.push({ name, value })
  }
  for (const [name, secret] of Object.entries(state.secrets)) {
    env.push({ name, valueFrom: { secretKeyRef: { name: secret.name, key: secret.key } } })
  }
  const spec = {
    taskCount: 1,
    template: { spec: {
      serviceAccountName: 'runtime@test-project.iam.gserviceaccount.com',
      maxRetries: 1,
      timeoutSeconds: '300',
      containers: [{ image: reportedImage, env, resources: { limits: { cpu: '1' } } }],
    } },
  }
  if (state.drift) spec.parallelism = 2
  save()
  return { spec: { template: { spec } }, status: { latestCreatedExecution: { name: 'fx-good' } } }
}
if (args[0] === 'run' && args[1] === 'jobs' && args[2] === 'describe') {
  output(jobJson())
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'jobs' && args[2] === 'executions' && args[3] === 'describe') {
  output({
    spec: { template: { spec: { containers: [{ image: 'us-central1-docker.pkg.dev/test-project/resplit-fx/fx-publish@sha256:' + 'a'.repeat(64) }] } } },
    status: { conditions: [{ type: 'Completed', status: 'True' }] },
  })
  process.exit(0)
}
if (args[0] === 'run' && args[1] === 'jobs' && args[2] === 'update') {
  const image = arg('--image=').slice('--image='.length)
  const destructive = args.find(value => /^--(set-env-vars|remove-env-vars|clear-env-vars|set-secrets|remove-secrets|clear-secrets)(=|$)/.test(value))
  if (destructive) {
    console.error('fake gcloud rejects destructive env flag: ' + destructive)
    process.exit(64)
  }
  const flagPairs = (prefix) => {
    const raw = arg(prefix)
    if (!raw) return []
    return raw.slice(prefix.length).split(',').filter(Boolean).map(pair => {
      const at = pair.indexOf('=')
      return [pair.slice(0, at), pair.slice(at + 1)]
    })
  }
  for (const [name, value] of flagPairs('--update-env-vars=')) {
    delete state.secrets[name]
    state.env[name] = value
  }
  for (const [name, reference] of flagPairs('--update-secrets=')) {
    // telemetry_drop models a job that accepts the update but comes back
    // without the OTLP header binding; the readback must catch it.
    if (state.scenario === 'telemetry_drop') continue
    const at = reference.lastIndexOf(':')
    delete state.env[name]
    state.secrets[name] = { name: reference.slice(0, at), key: reference.slice(at + 1) }
  }
  const rollback = image.endsWith('a'.repeat(64))
  state.image = image
  state.drift = rollback ? false : state.scenario === 'contract_fail'
  state.events.push(rollback ? 'rollback-image' : 'update-target')
  save()
  process.exit(0)
}

console.error('unexpected fake gcloud invocation:', args.join(' '))
process.exit(64)
`
}

function fakeCurlSource() {
  return `#!/usr/bin/env node
const fs = require('node:fs')
const args = process.argv.slice(2)
const state = JSON.parse(fs.readFileSync(process.env.FAKE_STATE, 'utf8'))
const url = args[args.length - 1]
if (args.some(value => value.includes('fake-artifact-registry-token'))) {
  console.error('Artifact Registry bearer leaked into curl argv')
  process.exit(65)
}
if (url.includes('.pkg.dev/v2/test-project/resplit-fx/fx-publish/manifests/sha256:')) {
  if (state.scenario === 'manifest_index_success' || state.scenario === 'manifest_index_ambiguous') {
    const manifests = [
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: 'sha256:' + 'c'.repeat(64),
        platform: { architecture: 'amd64', os: 'linux' },
      },
      {
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: 'sha256:' + 'd'.repeat(64),
        platform: { architecture: 'unknown', os: 'unknown' },
        annotations: { 'vnd.docker.reference.type': 'attestation-manifest' },
      },
    ]
    if (state.scenario === 'manifest_index_ambiguous') {
      manifests.push({
        mediaType: 'application/vnd.oci.image.manifest.v1+json',
        digest: 'sha256:' + 'e'.repeat(64),
        platform: { architecture: 'amd64', os: 'linux' },
      })
    }
    process.stdout.write(JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests,
    }))
  } else {
    process.stdout.write(JSON.stringify({
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
    }))
    if (state.scenario === 'manifest_transport_fail') process.exit(18)
  }
  process.exit(0)
}
console.error('unexpected fake curl URL:', url)
process.exit(64)
`
}
