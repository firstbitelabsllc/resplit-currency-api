# Resplit currency source moved

Develop Resplit in https://github.com/firstbitelabsllc/resplit-ios under
`services/currency/`. Follow the monorepo's `AGENTS.md` and the currency
package's instructions.

This repository retains history and the public `gh-pages` fallback used by
existing clients. Do not delete that branch or change its published URLs.
The daily publisher now runs from the monorepo; keep this repository's old
scheduled publisher disabled. Move worthwhile open changes into the monorepo.

GitHub Actions are disabled in this repository, so pull requests show no
checks. Run `npm test`, `go vet ./...` and `go test ./...` locally.
