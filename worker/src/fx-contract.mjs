import {
  normalizeISODate,
  todayDateString,
} from './date-utils.mjs'

const DEFAULT_ASSET_BASE_URL = 'https://resplit-currency-api.pages.dev'
export const DAY_MS = 86_400_000

export const MAX_FX_HISTORY_RANGE_DAYS = 366
export const DEFAULT_FX_FETCH_TIMEOUT_MS = 10_000
export const MAX_FX_JSON_BYTES = 10 * 1024 * 1024

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/**
 * @typedef {typeof fetch} FetchLike
 */

/**
 * @typedef {{
 *   generatedAt: string
 *   base: string
 *   earliestDate: string | null
 *   latestDate: string | null
 *   availableDates: string[]
 *   gapCount: number
 *   supportedCurrencies: string[]
 * }} ArchiveManifest
 */

/**
 * @typedef {{
 *   date: string
 *   base: string
 *   rates: Record<string, number>
 * }} ArchiveSnapshot
 */

/**
 * @typedef {{
 *   year: string
 *   base: string
 *   snapshots: ArchiveSnapshot[]
 * }} ArchiveYear
 */

/**
 * @typedef {{
 *   date: string
 *   from: string
 *   rates: Record<string, number>
 * }} LatestPayload
 */

/**
 * @typedef {{
 *   from: string
 *   to: string
 *   requestedDate: string
 *   resolvedDate: string
 *   rate: number
 *   resolutionKind: 'exact' | 'prior_day_fallback' | 'today_fallback'
 *   warning: string | null
 * }} FxQuoteResponse
 */

/**
 * @typedef {{
 *   date: string
 *   rate: number
 * }} FxHistoryPoint
 */

/**
 * @typedef {{
 *   from: string
 *   to: string
 *   start: string
 *   end: string
 *   points: FxHistoryPoint[]
 *   coverage: {
 *     requestedDays: number
 *     availableDays: number
 *     missingDayCount: number
 *     returnedRange: {
 *       start: string | null
 *       end: string | null
 *     }
 *     archiveLatestDate: string | null
 *     archiveGapCount: number
 *   }
 * }} FxHistoryResponse
 */

/**
 * @param {{
 *   from: string
 *   to: string
 *   date: string
 *   fetchImpl?: FetchLike
 *   baseUrl?: string
 * }} options
 * @returns {Promise<FxQuoteResponse>}
 */
export async function buildFxQuoteResponse({
  from,
  to,
  date,
  fetchImpl = fetch,
  baseUrl = DEFAULT_ASSET_BASE_URL,
}) {
  const fromCode = normalizeCurrencyCode(from)
  const toCode = normalizeCurrencyCode(to)
  const requestedDate = normalizeDate(date)
  const todayDate = todayDateString()

  if (fromCode === toCode) {
    return {
      from: fromCode,
      to: toCode,
      requestedDate,
      resolvedDate: requestedDate,
      rate: 1,
      resolutionKind: 'exact',
      warning: null,
    }
  }

  if (requestedDate === todayDate) {
    const latestQuote = await fetchLatestQuoteResponse({
      from: fromCode,
      to: toCode,
      requestedDate,
      fetchImpl,
      baseUrl,
    })
    if (latestQuote) {
      return latestQuote
    }
  }

  /** @type {ArchiveManifest | null} */
  let manifest = null
  try {
    manifest = await fetchJson(`${baseUrl}/archive-manifest.min.json`, fetchImpl)
  } catch (manifestError) {
    const latestQuote = await fetchLatestQuoteResponse({
      from: fromCode,
      to: toCode,
      requestedDate,
      fetchImpl,
      baseUrl,
    })
    if (latestQuote) {
      return latestQuote
    }
    throw manifestError
  }
  assertManifestSupportsCurrencyCodes(manifest, fromCode, toCode)

  /** @type {FxQuoteResponse | null} */
  let historicalQuote
  try {
    historicalQuote = await fetchHistoricalQuoteResponse({
      manifest,
      from: fromCode,
      to: toCode,
      requestedDate,
      fetchImpl,
      baseUrl,
    })
  } catch (historicalError) {
    const latestQuote = await fetchLatestQuoteResponse({
      from: fromCode,
      to: toCode,
      requestedDate,
      fetchImpl,
      baseUrl,
    })
    if (latestQuote) {
      return latestQuote
    }
    throw historicalError
  }
  if (historicalQuote) {
    return historicalQuote
  }

  const latestQuote = await fetchLatestQuoteResponse({
    from: fromCode,
    to: toCode,
    requestedDate,
    fetchImpl,
    baseUrl,
  })
  if (latestQuote) {
    return latestQuote
  }

  throw new Error(`Latest quote unavailable for ${fromCode}->${toCode}`)
}

/**
 * @param {{
 *   from: string
 *   to: string
 *   start: string
 *   end: string
 *   fetchImpl?: FetchLike
 *   baseUrl?: string
 * }} options
 * @returns {Promise<FxHistoryResponse>}
 */
export async function buildFxHistoryResponse({
  from,
  to,
  start,
  end,
  fetchImpl = fetch,
  baseUrl = DEFAULT_ASSET_BASE_URL,
}) {
  const fromCode = normalizeCurrencyCode(from)
  const toCode = normalizeCurrencyCode(to)
  const normalizedStart = normalizeDate(start)
  const normalizedEnd = normalizeDate(end)

  if (normalizedStart > normalizedEnd) {
    throw new Error(`Invalid date range: ${normalizedStart} > ${normalizedEnd}`)
  }

  assertHistoryRangeWithinLimit(normalizedStart, normalizedEnd)

  if (fromCode === toCode) {
    const dates = enumerateDates(normalizedStart, normalizedEnd)
    return {
      from: fromCode,
      to: toCode,
      start: normalizedStart,
      end: normalizedEnd,
      points: dates.map(dateValue => ({ date: dateValue, rate: 1 })),
      coverage: {
        requestedDays: dates.length,
        availableDays: dates.length,
        missingDayCount: 0,
        returnedRange: {
          start: dates[0] ?? null,
          end: dates[dates.length - 1] ?? null,
        },
        archiveLatestDate: normalizedEnd,
        archiveGapCount: 0,
      },
    }
  }

  const manifest = await fetchJson(`${baseUrl}/archive-manifest.min.json`, fetchImpl)
  assertManifestSupportsCurrencyCodes(manifest, fromCode, toCode)
  const requestedDates = enumerateDates(normalizedStart, normalizedEnd)
  const availableDates = [...new Set(
    manifest.availableDates.filter(
      dateValue => dateValue >= normalizedStart && dateValue <= normalizedEnd
    )
  )].sort((lhs, rhs) => lhs.localeCompare(rhs))
  const years = [...new Set(availableDates.map(dateValue => dateValue.slice(0, 4)))]
  const yearPayloads = await Promise.all(
    years.map(year => fetchJson(`${baseUrl}/archive-years/${year}.min.json`, fetchImpl))
  )

  /** @type {Map<string, ArchiveSnapshot>} */
  const snapshotsByDate = new Map()
  for (const payload of yearPayloads) {
    for (const snapshot of payload.snapshots) {
      snapshotsByDate.set(snapshot.date, snapshot)
    }
  }

  const points = availableDates.flatMap(dateValue => {
    const snapshot = snapshotsByDate.get(dateValue)
    if (!snapshot) return []
    const rate = computeCrossRate(snapshot.rates, fromCode, toCode)
    if (!rate) return []
    return [{ date: dateValue, rate }]
  })

  return {
    from: fromCode,
    to: toCode,
    start: normalizedStart,
    end: normalizedEnd,
    points,
    coverage: {
      requestedDays: requestedDates.length,
      availableDays: points.length,
      missingDayCount: Math.max(requestedDates.length - points.length, 0),
      returnedRange: {
        start: points[0]?.date ?? null,
        end: points[points.length - 1]?.date ?? null,
      },
      archiveLatestDate: manifest.latestDate,
      archiveGapCount: computeRangeGapCount(availableDates),
    },
  }
}

/**
 * @param {{
 *   manifest: ArchiveManifest
 *   from: string
 *   to: string
 *   requestedDate: string
 *   fetchImpl: FetchLike
 *   baseUrl: string
 * }} options
 * @returns {Promise<FxQuoteResponse | null>}
 */
async function fetchHistoricalQuoteResponse({
  manifest,
  from,
  to,
  requestedDate,
  fetchImpl,
  baseUrl,
}) {
  const candidateDates = [...manifest.availableDates]
    .filter(dateValue => dateValue <= requestedDate)
    .sort((lhs, rhs) => rhs.localeCompare(lhs))

  /** @type {Map<string, Map<string, ArchiveSnapshot>>} */
  const yearSnapshotCache = new Map()

  for (const historicalResolvedDate of candidateDates) {
    const year = historicalResolvedDate.slice(0, 4)
    let snapshotsByDate = yearSnapshotCache.get(year)
    if (!snapshotsByDate) {
      /** @type {ArchiveYear} */
      const yearPayload = await fetchJson(`${baseUrl}/archive-years/${year}.min.json`, fetchImpl)
      snapshotsByDate = new Map(
        yearPayload.snapshots.map(snapshot => [snapshot.date, snapshot])
      )
      yearSnapshotCache.set(year, snapshotsByDate)
    }

    const snapshot = snapshotsByDate.get(historicalResolvedDate)
    if (!snapshot) continue

    const historicalRate = computeCrossRate(snapshot.rates, from, to)
    if (historicalRate === null) continue

    const resolutionKind =
      historicalResolvedDate === requestedDate ? 'exact' : 'prior_day_fallback'
    return {
      from,
      to,
      requestedDate,
      resolvedDate: historicalResolvedDate,
      rate: historicalRate,
      resolutionKind,
      warning:
        resolutionKind === 'prior_day_fallback'
          ? `Using ${historicalResolvedDate} rate for ${requestedDate}.`
          : null,
    }
  }

  return null
}

/**
 * @param {{
 *   from: string
 *   to: string
 *   requestedDate: string
 *   fetchImpl: FetchLike
 *   baseUrl: string
 * }} options
 * @returns {Promise<FxQuoteResponse | null>}
 */
async function fetchLatestQuoteResponse({
  from,
  to,
  requestedDate,
  fetchImpl,
  baseUrl,
}) {
  try {
    /** @type {LatestPayload} */
    const latestPayload = await fetchJson(`${baseUrl}/latest/${from.toLowerCase()}.json`, fetchImpl)
    const latestRate = latestPayload.rates[to.toLowerCase()]
    if (typeof latestRate !== 'number' || !Number.isFinite(latestRate) || latestRate <= 0) {
      return null
    }

    const latestFrom = normalizeCurrencyCode(latestPayload.from)
    const resolvedDate = normalizeDate(latestPayload.date)
    const todayDate = todayDateString()
    if (latestFrom !== from || resolvedDate > todayDate) {
      return null
    }

    const resolutionKind =
      resolvedDate === requestedDate
        ? 'exact'
        : requestedDate === todayDate
          ? 'prior_day_fallback'
          : 'today_fallback'

    return {
      from,
      to,
      requestedDate,
      resolvedDate,
      rate: latestRate,
      resolutionKind,
      warning: buildLatestWarning(requestedDate, resolvedDate, resolutionKind),
    }
  } catch {
    return null
  }
}

/**
 * @template T
 * @param {string} url
 * @param {FetchLike} fetchImpl
 * @returns {Promise<T>}
 */
async function fetchJson(
  url,
  fetchImpl,
  { timeoutMs = DEFAULT_FX_FETCH_TIMEOUT_MS, maxBytes = MAX_FX_JSON_BYTES } = {}
) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_FX_FETCH_TIMEOUT_MS
  const effectiveMaxBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0
    ? maxBytes
    : MAX_FX_JSON_BYTES

  const response = await fetchImpl(url, {
    method: 'GET',
    cache: 'no-store',
    signal: AbortSignal.timeout(effectiveTimeoutMs),
  })

  if (!response.ok) {
    throw new Error(`Fetch failed: ${response.status} ${url}`)
  }

  const contentLength = response.headers?.get?.('content-length')
  if (contentLength !== null && contentLength !== undefined) {
    const trimmedLength = String(contentLength).trim()
    if (/^\d+$/.test(trimmedLength) && BigInt(trimmedLength) > BigInt(effectiveMaxBytes)) {
      throw new Error(`Fetch payload too large: ${trimmedLength} bytes > ${effectiveMaxBytes} (${url})`)
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
        total += chunk.byteLength
        if (total > effectiveMaxBytes) {
          try {
            await reader.cancel('fx_payload_too_large')
          } catch {
            // Best-effort cancellation; still reject deterministically.
          }
          throw new Error(`Fetch payload too large: ${total} bytes > ${effectiveMaxBytes} (${url})`)
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return /** @type {T} */ (JSON.parse(textDecoder.decode(bytes)))
  }

  if (typeof response.text === 'function') {
    const text = await response.text()
    const byteLength = textEncoder.encode(text).byteLength
    if (byteLength > effectiveMaxBytes) {
      throw new Error(`Fetch payload too large: ${byteLength} bytes > ${effectiveMaxBytes} (${url})`)
    }
    return /** @type {T} */ (JSON.parse(text))
  }

  return /** @type {Promise<T>} */ (response.json())
}

/**
 * @param {Record<string, number>} rates
 * @param {string} from
 * @param {string} to
 * @returns {number | null}
 */
function computeCrossRate(rates, from, to) {
  if (!rates || typeof rates !== 'object') return null
  const fromKey = from.toLowerCase()
  const toKey = to.toLowerCase()

  if (fromKey === toKey) return 1
  if (fromKey === 'eur') {
    if (!Object.hasOwn(rates, toKey)) return null
    const rate = rates[toKey]
    return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : null
  }
  if (toKey === 'eur') {
    if (!Object.hasOwn(rates, fromKey)) return null
    const rate = rates[fromKey]
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return null
    const inverse = 1 / rate
    return Number.isFinite(inverse) && inverse > 0 ? inverse : null
  }

  if (!Object.hasOwn(rates, fromKey) || !Object.hasOwn(rates, toKey)) return null
  const fromRate = rates[fromKey]
  const toRate = rates[toKey]
  if (typeof fromRate !== 'number' || !Number.isFinite(fromRate) || fromRate <= 0) return null
  if (typeof toRate !== 'number' || !Number.isFinite(toRate) || toRate <= 0) return null
  const cross = toRate / fromRate
  return Number.isFinite(cross) && cross > 0 ? cross : null
}

/**
 * @param {string} start
 * @param {string} end
 * @returns {string[]}
 */
function enumerateDates(start, end) {
  const dates = []
  let cursor = new Date(`${start}T00:00:00Z`)
  const endDate = new Date(`${end}T00:00:00Z`)

  while (cursor <= endDate) {
    dates.push(cursor.toISOString().slice(0, 10))
    cursor = new Date(cursor.getTime() + DAY_MS)
  }

  return dates
}

/**
 * @param {string} start
 * @param {string} end
 */
function assertHistoryRangeWithinLimit(start, end) {
  const inclusiveDays = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS + 1
  if (inclusiveDays > MAX_FX_HISTORY_RANGE_DAYS) {
    throw new Error(`Invalid date range: maximum ${MAX_FX_HISTORY_RANGE_DAYS} days`)
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
export function normalizeCurrencyCode(value) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid currency code: ${value}`)
  }
  const normalized = value.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new Error(`Invalid currency code: ${value}`)
  }
  return normalized
}

/**
 * @param {ArchiveManifest} manifest
 * @param {...string} codes
 */
function assertManifestSupportsCurrencyCodes(manifest, ...codes) {
  if (
    !Array.isArray(manifest.supportedCurrencies) ||
    manifest.supportedCurrencies.some(currency => typeof currency !== 'string')
  ) {
    throw new Error('FX archive manifest supported currencies unavailable')
  }

  const supportedCurrencies = new Set(
    manifest.supportedCurrencies.map(currency => currency.toUpperCase())
  )
  for (const code of codes) {
    if (!supportedCurrencies.has(code)) {
      throw new Error(`Invalid currency code: ${code}`)
    }
  }
}

/**
 * @param {string} value
 * @returns {string}
 */
function normalizeDate(value) {
  return normalizeISODate(value)
}

/**
 * @param {string} requestedDate
 * @param {string} resolvedDate
 * @param {FxQuoteResponse['resolutionKind']} resolutionKind
 * @returns {string | null}
 */
function buildLatestWarning(requestedDate, resolvedDate, resolutionKind) {
  switch (resolutionKind) {
  case 'exact':
    return null
  case 'prior_day_fallback':
    return `Using latest available rate (${resolvedDate}) for ${requestedDate}.`
  case 'today_fallback':
    return `Using today’s rate (${resolvedDate}) because ${requestedDate} is unavailable.`
  }
}

/**
 * @param {string[]} availableDates
 * @returns {number}
 */
function computeRangeGapCount(availableDates) {
  const sortedDates = [...availableDates].sort((lhs, rhs) => lhs.localeCompare(rhs))
  let gapCount = 0

  for (let index = 1; index < sortedDates.length; index += 1) {
    const previous = sortedDates[index - 1]
    const current = sortedDates[index]
    if (!previous || !current) continue
    const previousDate = new Date(`${previous}T00:00:00Z`)
    const currentDate = new Date(`${current}T00:00:00Z`)
    const diffDays = Math.round((currentDate.getTime() - previousDate.getTime()) / DAY_MS)
    if (diffDays > 1) {
      gapCount += diffDays - 1
    }
  }

  return gapCount
}
