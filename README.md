# Resplit Currency API

Daily FX rates for **166 fiat currencies** (per live `meta.json`), served as precomputed static JSON on Cloudflare Pages with a dedicated Cloudflare Worker for canonical `quote`, `history`, and `coverage` endpoints.

Forked from [fawazahmed0/exchange-api](https://github.com/fawazahmed0/exchange-api) under the [existing license](LICENSE) and adapted for [Resplit](https://apps.apple.com/us/app/resplit-receipt-splitter/id6466376742).

> **Repository status:** Active development and the live scheduled FX publisher now run from the Resplit monorepo (`services/currency`). The stale OCR, sideload, and App Attest service copies were removed from this public `HEAD` (preserved in git history) so this repository stays focused on the public FX static spine, Go FX publisher (`cmd/fx-publish`, `internal/fx`), Worker (`worker/`), and [OpenAPI spec](openapi/openapi.yaml).

## Architecture: Static-First Spine and Blast-Radius Split

The product's hot path is read-heavy: clients requesting `/latest/{code}.json` and historical windows across 166 currencies. The system separates zero-compute static reads from stateful or secret-holding services (see [README-gcp.md](README-gcp.md) for the full GCP/Go design):

- **Static-first read spine (zero compute on reads):** A daily publish job writes one precomputed JSON file per base currency plus immutable archive manifests and per-year payloads. CDN edge caches serve reads directly; clients compute cross-rates locally (`to/from` against a common base, matching the Worker's `computeCrossRate`).
- **Isolated publisher with 2-of-3 quorum and freshness gate:** The Go publisher (`cmd/fx-publish`, `internal/fx`) reconciles upstream rate sources and refuses to promote a failed quorum, leaving the last-good static snapshot intact so reads never see partial or corrupted updates.
- **Canonical edge Worker (`fx.resplit.app`):** Thin `quote`, `history`, and `coverage` endpoints layered over the static archive artifacts, mirrored on Vercel routes so mobile clients can fail over without changing request semantics.
- **Blast-radius isolation:** Secret-holding services (OCR, device attestation, and photo sideload) are isolated in the Resplit monorepo so an abuse spike or outage in those paths cannot take down FX reads.

| Layer | Surface | Holds | Failure Blast Radius |
| --- | --- | --- | --- |
| **FX static read** | Cloudflare Pages / GCS + CDN | Public precomputed JSON | None (static) |
| **FX canonical API** | Cloudflare Worker (`fx.resplit.app`) | No secrets, no device state | Falls back to mirror or static JSON |
| **FX publisher** | Scheduled publish job (`cmd/fx-publish` / `currscript.js`) | Upstream fetch + quorum/freshness gate | Stale rates at worst; last-good stays live |

## Live Evidence and API Contract

- **Live currency count:** `166` currencies verified in `https://resplit-currency-api.pages.dev/meta.json`.
- **Snapshot archive coverage:** `396` committed daily snapshots in `snapshot-archive/` spanning `2025-09-13` through `2026-10-17` (retained in this repo; subsequent daily publishes run from the Resplit monorepo).
- **OpenAPI specification:** [`openapi/openapi.yaml`](openapi/openapi.yaml).

### Public Static Endpoints

```text
https://resplit-currency-api.pages.dev/latest/{code}.json
https://resplit-currency-api.pages.dev/history/30d/{code}.json
https://resplit-currency-api.pages.dev/meta.json
https://resplit-currency-api.pages.dev/snapshots/base-rates.json
https://resplit-currency-api.pages.dev/archive-manifest.json
https://resplit-currency-api.pages.dev/archive-years/2026.json
```

GitHub Pages fallback:

```text
https://firstbitelabsllc.github.io/resplit-currency-api/latest/{code}.json
```

### Canonical FX Worker Endpoints

Primary (`https://fx.resplit.app`) and contract mirrors (`https://www.resplit.app/api/fx`, `https://staging.resplit.app/api/fx`):

```text
GET /quote?from=AED&to=USD&date=2026-02-27
GET /history?from=AED&to=USD&start=2026-02-18&end=2026-02-27
GET /coverage?from=AED&to=USD&anchorDate=2026-02-27&days=30
GET /health
```

- `/quote` returns `from`, `to`, `requestedDate`, `resolvedDate`, `rate`, `resolutionKind` (`exact` | `prior_day_fallback` | `today_fallback`), and `warning`, cached with `Cache-Control: public, s-maxage=3600, stale-while-revalidate=86400`.
- `/history` returns `points[]` (`{ date, rate }`) plus `coverage` (`requestedDays`, `availableDays`, `missingDayCount`, `returnedRange`, `archiveLatestDate`, `archiveGapCount`).
- `/coverage` returns `quote`, `historyCoverage`, `freshness`, `mismatchCount`, and `signals` with `Cache-Control: no-store`.
- `/cron/fx-canary` (or the Worker's built-in `0 13 * * *` UTC cron trigger) runs representative `quote`, `history`, and `coverage` probes against the retained archive window.

### Example Response

```text
GET https://resplit-currency-api.pages.dev/latest/aed.json
```

```json
{
  "date": "2026-02-27",
  "from": "aed",
  "rates": {
    "usd": 0.27229408,
    "eur": 0.25165782,
    "myr": 1.17830000
  }
}
```

## Local Verification

```bash
# Go FX publisher and reconciliation tests
go vet ./...
go test -race -count=1 ./...

# Node / Cloudflare Worker contract and sanity tests
npm ci
npm test
```

Additional local scripts:

```bash
npm run check
# Generates package/, validates artifact integrity, and runs unit tests

npm run backfill:history -- --from 2026-05-12 --to 2026-05-23 --reference snapshot-archive/2026-05-24.json
# Dry-run: builds complete missing snapshots from the approved source/derivation contract
```

## Backfill Contract

The committed snapshot archive retains a rolling 400-day span so year-old receipts still resolve historical rates. Small archive gaps are surfaced through `archive-manifest.json` and `/coverage` rather than silently papered over. The safe backfill contract uses `fxapi-pair-history` plus explicit 1:1 peg derivations (`fok<-dkk`, `kid<-aud`, `tvd<-aud`) only when the local code is omitted and the anchor currency is present; independent market rates are never synthesized.

## Observability

- Worker runtime monitoring (`worker/src/monitoring.mjs`) and publisher wrappers (`scripts/sentry-monitoring.js`, `scripts/sentry-checkin.js`) capture grouped errors, structured logs, and daily canary check-ins.
- Grafana dashboard definition: `grafana/dashboards/resplit-fx-observability.json` (FX Worker telemetry only).

## License and Attribution

Originally forked from [fawazahmed0/exchange-api](https://github.com/fawazahmed0/exchange-api). See [LICENSE](LICENSE) for full terms.
