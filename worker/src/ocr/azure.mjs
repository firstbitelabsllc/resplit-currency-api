// Azure Document Intelligence v4 forward. This is the ONLY place the Azure key is
// read (from `env.AZURE_OCR_KEY`, a wrangler secret) — it never reaches the client.
// Grain-agnostic transport: it submits the image + fetches the analyze result and
// returns Azure's raw shape + status. Response contract shaping (envelope vs
// ScannedReceipt) is the router's job, decided separately. Mirrors the exact model
// + api-version the iOS client used: prebuilt-receipt / 2024-11-30.

const RECEIPT_MODEL_ID = 'prebuilt-receipt'
const LAYOUT_MODEL_ID = 'prebuilt-layout'
const API_VERSION = '2024-11-30'
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const MAX_FETCH_TIMEOUT_MS = 60_000
const HTTP_FAILURE_CODES = Object.freeze({
  rateLimited: 'upstream_rate_limited',
  rejected: 'upstream_rejected',
})

export const OCR_PROVIDER = 'azure-di'

class AzureConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'AzureConfigError'
  }
}

/**
 * @param {{ AZURE_OCR_ENDPOINT?: string, AZURE_OCR_KEY?: string }} env
 * @returns {{ endpoint: string, key: string }}
 */
function readConfig(env) {
  const endpoint = (env.AZURE_OCR_ENDPOINT || '').trim().replace(/\/+$/, '')
  const key = env.AZURE_OCR_KEY || ''
  if (!endpoint || !key) {
    throw new AzureConfigError('AZURE_OCR_ENDPOINT and AZURE_OCR_KEY must be configured (wrangler secret)')
  }
  return { endpoint, key }
}

function httpFailureCode(status) {
  return status === 429 ? HTTP_FAILURE_CODES.rateLimited : HTTP_FAILURE_CODES.rejected
}

function bodyFailureCode(error, signal) {
  if (signal?.aborted) return 'transport_timeout'
  return error?.name === 'SyntaxError' ? 'malformed_output' : 'transport_error'
}

/**
 * Keep the Worker-side deadline configurable without letting malformed or
 * surprising values silently remove the guard. One millisecond remains valid
 * for hermetic tests; production is explicitly pinned to the 15-second default.
 *
 * @param {unknown} value
 * @returns {number}
 */
export function resolveAzureFetchTimeoutMs(value) {
  const raw = typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : ''
  if (!/^\d+$/.test(raw)) return DEFAULT_FETCH_TIMEOUT_MS

  const timeoutMs = Number(raw)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_FETCH_TIMEOUT_MS) {
    return DEFAULT_FETCH_TIMEOUT_MS
  }
  return timeoutMs
}

const OPERATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,256}$/

/**
 * Run one Azure transport call under its own deadline. Keep the timeout active
 * until the caller invokes `cleanup()` after reading the response body so a
 * stalled body read still times out deterministically. Redirects are disabled
 * so the subscription key header is never forwarded to another origin.
 *
 * @param {string} url
 * @param {RequestInit} init
 * @param {{ AZURE_OCR_FETCH_TIMEOUT_MS?: string | number }} env
 * @returns {Promise<{ response: Response | null, signal: AbortSignal, cleanup: () => void, failure: { httpStatus: number, errorBody: string, failureCode: string } | null }>}
 */
async function fetchAzure(url, init, env) {
  const controller = new AbortController()
  const timeout = setTimeout(
    () => controller.abort('azure_timeout'),
    resolveAzureFetchTimeoutMs(env.AZURE_OCR_FETCH_TIMEOUT_MS),
  )
  const cleanup = () => clearTimeout(timeout)

  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'manual',
      signal: controller.signal,
    })
    return { response, signal: controller.signal, cleanup, failure: null }
  } catch {
    cleanup()
    const timedOut = controller.signal.aborted
    return {
      response: null,
      signal: controller.signal,
      cleanup,
      failure: {
        httpStatus: timedOut ? 504 : 502,
        errorBody: timedOut ? 'azure_timeout' : 'azure_transport_error',
        failureCode: timedOut ? 'transport_timeout' : 'transport_error',
      },
    }
  }
}

const analyzeUrl = (endpoint, { modelId = RECEIPT_MODEL_ID, features = [] } = {}) => {
  const params = new URLSearchParams({ 'api-version': API_VERSION, locale: 'en' })
  if (features.length > 0) params.set('features', features.join(','))
  return `${endpoint}/documentintelligence/documentModels/${modelId}:analyze?${params}`
}

const resultUrl = (endpoint, operationId, { modelId = RECEIPT_MODEL_ID } = {}) =>
  `${endpoint}/documentintelligence/documentModels/${modelId}/analyzeResults/${encodeURIComponent(operationId)}?api-version=${API_VERSION}`

/**
 * Pull the analyze-result id out of the Azure response. Azure returns the poll
 * URL in `Operation-Location`; its last path segment is the result id. Falls back
 * to `apim-request-id` (the id the legacy iOS client used).
 *
 * @param {Headers} headers
 * @returns {string | null}
 */
function validOperationId(candidate) {
  if (typeof candidate !== 'string') return null
  const trimmed = candidate.trim()
  return OPERATION_ID_PATTERN.test(trimmed) ? trimmed : null
}

function extractOperationId(headers, endpoint, modelId = RECEIPT_MODEL_ID) {
  const loc = headers.get('operation-location') || headers.get('Operation-Location')
  if (loc) {
    try {
      const parsed = new URL(loc)
      const expectedOrigin = new URL(endpoint).origin
      const expectedPrefix = `/documentintelligence/documentModels/${modelId}/analyzeResults/`
      if (parsed.origin === expectedOrigin && parsed.pathname.startsWith(expectedPrefix)) {
        const remainder = parsed.pathname.slice(expectedPrefix.length)
        const valid = validOperationId(remainder)
        if (valid) return valid
      }
    } catch {
      // fall through to apim-request-id
    }
  }
  return validOperationId(headers.get('apim-request-id'))
}

/**
 * Submit a receipt image to Azure DI for analysis (async — returns an operation id
 * the caller polls). Does NOT block on completion.
 *
 * @param {ArrayBuffer | Uint8Array} imageBytes
 * @param {string} contentType - e.g. 'image/jpeg'
 * @param {{ AZURE_OCR_ENDPOINT?: string, AZURE_OCR_KEY?: string }} env
 * @returns {Promise<{ ok: boolean, httpStatus: number, operationId: string | null, errorBody: string | null }>}
 */
async function submitAnalyze(imageBytes, contentType, env, options = {}) {
  const { endpoint, key } = readConfig(env)
  const { response: res, cleanup, failure } = await fetchAzure(analyzeUrl(endpoint, options), {
    method: 'POST',
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'Content-Type': contentType || 'image/jpeg',
    },
    body: imageBytes,
  }, env)

  if (failure) {
    return { ok: false, httpStatus: failure.httpStatus, operationId: null, errorBody: failure.errorBody, failureCode: failure.failureCode }
  }

  try {
    if (res.status === 202 || res.status === 200) {
      return {
        ok: true,
        httpStatus: res.status,
        operationId: extractOperationId(res.headers, endpoint, options.modelId),
        errorBody: null,
      }
    }
    let errorBody = ''
    let failureCode = httpFailureCode(res.status)
    try {
      errorBody = await res.text()
    } catch { /* The HTTP status still supplies the closed provider code. */ }
    return { ok: false, httpStatus: res.status, operationId: null, errorBody: errorBody.slice(0, 500), failureCode }
  } finally {
    cleanup()
  }
}

export async function submitReceiptAnalyze(imageBytes, contentType, env) {
  return submitAnalyze(imageBytes, contentType, env, { modelId: RECEIPT_MODEL_ID })
}

export async function submitLayoutKeyValueAnalyze(imageBytes, contentType, env) {
  return submitAnalyze(imageBytes, contentType, env, {
    modelId: LAYOUT_MODEL_ID,
    features: ['keyValuePairs'],
  })
}

/**
 * Fetch the analyze result for a previously-submitted operation. Returns Azure's
 * raw JSON body + its `status` (notStarted | running | succeeded | failed).
 *
 * @param {string} operationId
 * @param {{ AZURE_OCR_ENDPOINT?: string, AZURE_OCR_KEY?: string }} env
 * @returns {Promise<{ ok: boolean, httpStatus: number, status: string | null, body: unknown, errorBody: string | null }>}
 */
async function getAnalyzeResult(operationId, env, options = {}) {
  const { endpoint, key } = readConfig(env)
  const { response: res, signal, cleanup, failure } = await fetchAzure(resultUrl(endpoint, operationId, options), {
    method: 'GET',
    headers: { 'Ocp-Apim-Subscription-Key': key },
  }, env)

  if (failure) {
    return {
      ok: false,
      httpStatus: failure.httpStatus,
      status: null,
      body: null,
      errorBody: failure.errorBody,
      failureCode: failure.failureCode,
    }
  }

  try {
    if (res.status !== 200) {
      let errorBody = ''
      let failureCode = httpFailureCode(res.status)
      try {
        errorBody = await res.text()
      } catch { /* The HTTP status still supplies the closed provider code. */ }
      return { ok: false, httpStatus: res.status, status: null, body: null, errorBody: errorBody.slice(0, 500), failureCode }
    }

    let body
    try {
      body = await res.json()
    } catch (error) {
      return {
        ok: false,
        httpStatus: 200,
        status: null,
        body: null,
        errorBody: null,
        failureCode: bodyFailureCode(error, signal),
      }
    }
    const status = body && typeof body === 'object' && !Array.isArray(body) ? body.status : null
    if (!['notStarted', 'running', 'succeeded', 'failed'].includes(status)) {
      return { ok: false, httpStatus: 200, status: null, body: null, errorBody: null, failureCode: 'malformed_output' }
    }
    return { ok: true, httpStatus: 200, status, body, errorBody: null, failureCode: null }
  } finally {
    cleanup()
  }
}

export async function getReceiptAnalyzeResult(operationId, env) {
  return getAnalyzeResult(operationId, env, { modelId: RECEIPT_MODEL_ID })
}

export async function getLayoutKeyValueAnalyzeResult(operationId, env) {
  return getAnalyzeResult(operationId, env, { modelId: LAYOUT_MODEL_ID })
}
