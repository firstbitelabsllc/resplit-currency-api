const test = require('node:test')
const assert = require('node:assert/strict')

test('fx-contract: enforces timeout, streaming byte cap, and guards cross-rate overflow and non-string codes', async () => {
  const {
    buildFxHistoryResponse,
    buildFxQuoteResponse,
    normalizeCurrencyCode,
    MAX_FX_JSON_BYTES,
  } = await import('../worker/src/fx-contract.mjs')

  for (const badCode of [null, undefined, 42, {}]) {
    assert.throws(() => normalizeCurrencyCode(badCode), /Invalid currency code/)
  }

  let capturedSignal = null
  await assert.rejects(
    () => buildFxHistoryResponse({
      from: 'USD',
      to: 'EUR',
      start: '2026-11-01',
      end: '2026-11-02',
      baseUrl: 'https://assets.example',
      fetchImpl: async (_url, init) => {
        capturedSignal = init?.signal
        return new Response('{}', {
          status: 200,
          headers: { 'content-length': '9'.repeat(400) },
        })
      },
    }),
    /Fetch payload too large/
  )
  assert.ok(capturedSignal instanceof AbortSignal)

  // Extreme subnormal rate must not produce Infinity/null rate on historical lookup.
  await assert.rejects(
    () => buildFxQuoteResponse({
      from: 'AAA',
      to: 'BBB',
      date: '2026-11-01',
      baseUrl: 'https://assets.example',
      fetchImpl: async (url) => {
        if (String(url).endsWith('/archive-manifest.min.json')) {
          return Response.json({
            earliestDate: '2026-11-01',
            latestDate: '2026-11-01',
            availableDates: ['2026-11-01'],
            gapCount: 0,
            supportedCurrencies: ['eur', 'aaa', 'bbb'],
          })
        }
        if (String(url).endsWith('/archive-years/2026.min.json')) {
          return Response.json({
            year: '2026',
            base: 'eur',
            snapshots: [{ date: '2026-11-01', base: 'eur', rates: { eur: 1, aaa: 1e-308, bbb: 1e308 } }],
          })
        }
        return new Response('not found', { status: 404 })
      },
    }),
    /Latest quote unavailable for AAA->BBB/
  )
  assert.equal(MAX_FX_JSON_BYTES, 10 * 1024 * 1024)
})

test('date-utils and request-id reject invalid non-integer days and non-string ids', async () => {
  const { dateDaysBefore } = await import('../worker/src/date-utils.mjs')
  const { isValidCorrelationId } = await import('../worker/src/request-id.mjs')

  for (const badDays of [NaN, Infinity, -Infinity, 1.5, '1', null]) {
    assert.throws(() => dateDaysBefore('2026-12-21', badDays), /Invalid days/)
  }
  assert.equal(dateDaysBefore('2026-12-21', 2), '2026-12-19')

  for (const badId of [null, undefined, 99, {}]) {
    assert.equal(isValidCorrelationId(badId), false)
  }
  assert.equal(isValidCorrelationId('trace_ok-1.2:3'), true)
})

test('ocr/attest: decodeCbor and parseAuthData fail closed with AttestError on truncated, DoS, and prototype-pollution inputs', async () => {
  const { AttestError, decodeCbor, parseAuthData } = await import('../worker/src/ocr/attest.mjs')

  // Truncated byte string (major 2 declaring 10 bytes with only 2 present).
  assert.throws(
    () => decodeCbor(new Uint8Array([0x4a, 0x01, 0x02])),
    (err) => err instanceof AttestError && err.code === 'CBOR_BAD'
  )

  // Malicious array count DoS (major 4 declaring 0x7fffffff elements in 5 bytes).
  assert.throws(
    () => decodeCbor(new Uint8Array([0x9a, 0x7f, 0xff, 0xff, 0xff])),
    (err) => err instanceof AttestError && err.code === 'CBOR_BAD'
  )

  // Deeply nested arrays exceeding MAX_CBOR_DEPTH.
  const deep = new Uint8Array(40).fill(0x81)
  deep[39] = 0x00
  assert.throws(
    () => decodeCbor(deep),
    (err) => err instanceof AttestError && err.code === 'CBOR_BAD'
  )

  // Prototype-pollution map key "__proto__".
  const protoKey = new TextEncoder().encode('__proto__')
  const protoMap = new Uint8Array([0xa1, 0x60 | protoKey.length, ...protoKey, 0x01])
  assert.throws(
    () => decodeCbor(protoMap),
    (err) => err instanceof AttestError && err.code === 'CBOR_BAD'
  )

  // Valid CBOR map uses null prototype.
  const okMap = decodeCbor(new Uint8Array([0xa1, 0x61, 0x61, 0x07]))
  assert.equal(Object.getPrototypeOf(okMap), null)
  assert.equal(okMap.a, 7)

  // Truncated attested credential header (40 bytes: > 37 but < 55).
  assert.throws(
    () => parseAuthData(new Uint8Array(40)),
    (err) => err instanceof AttestError && err.code === 'AUTHDATA_SHORT'
  )

  // Credential ID length exceeding remaining authData bytes.
  const truncatedCred = new Uint8Array(56)
  truncatedCred[53] = 0x00
  truncatedCred[54] = 0x10 // declares 16 bytes, only 1 byte follows
  assert.throws(
    () => parseAuthData(truncatedCred),
    (err) => err instanceof AttestError && err.code === 'AUTHDATA_SHORT'
  )
})

test('ocr/azure: disables redirects, validates operationId against traversal, and keeps timeout active during body read', async () => {
  const { submitReceiptAnalyze, getReceiptAnalyzeResult } = await import('../worker/src/ocr/azure.mjs')
  const env = {
    AZURE_OCR_ENDPOINT: 'https://ocr.example.test',
    AZURE_OCR_KEY: 'test-secret-key',
    AZURE_OCR_FETCH_TIMEOUT_MS: '25',
  }

  const originalFetch = global.fetch
  try {
    let seenRedirect = null
    global.fetch = async (_url, init) => {
      seenRedirect = init.redirect
      return new Response(null, {
        status: 202,
        headers: {
          'operation-location': 'https://ocr.example.test/documentintelligence/documentModels/prebuilt-receipt/analyzeResults/..',
          'apim-request-id': '../escape',
        },
      })
    }

    const submit = await submitReceiptAnalyze(new Uint8Array([1, 2, 3]), 'image/jpeg', env)
    assert.equal(seenRedirect, 'manual')
    assert.equal(submit.ok, true)
    assert.equal(submit.operationId, null)

    // Body read stalls past the 25ms deadline: controller signal must abort it as transport_timeout.
    // Fallback timer at 150ms ensures fail-on-base runs fail fast instead of hanging forever.
    global.fetch = async (_url, init) => ({
      status: 200,
      headers: new Headers(),
      json() {
        return new Promise((resolve, reject) => {
          const fallback = setTimeout(() => resolve({ status: 'succeeded' }), 150)
          init.signal.addEventListener('abort', () => {
            clearTimeout(fallback)
            reject(new DOMException('aborted', 'AbortError'))
          }, { once: true })
        })
      },
    })

    const poll = await getReceiptAnalyzeResult('op-valid-123', env)
    assert.equal(poll.ok, false)
    assert.equal(poll.failureCode, 'transport_timeout')
  } finally {
    global.fetch = originalFetch
  }
})
