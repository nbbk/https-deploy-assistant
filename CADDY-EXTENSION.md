# Enhanced Caddy build contract

The extension has passed isolated Pebble runtime checks for manual renewal, immediate live certificate replacement, subsequent automatic renewal, and failure preservation. This is not a public CA issuance result. Native Linux installation, intentional failure rollback to enhanced and stock Caddy, and successful stock-to-enhanced upgrade passed [CI 46300344633](https://github.com/nbbk/https-deploy-assistant/actions/runs/46300344633) at source `c04b0844c2b55902f3ac5047db75eacf8ca311ef`. Start-limit state is isolated between independent test scenarios following independent review. See docs/validation.md for the remaining validation boundaries.

- Upstream: `github.com/caddyserver/caddy/v2@v2.11.9`
- Official git commit: `0d98caea58f794f88e709b1bef2880996a471bca`
- Go module checksum: `h1:bhZtcRKQOq0fuLvEgCdPYvUxXyGn9kzjG4lh2332DTE=`
- Official module zip SHA256: `fdac2c0901e3e4064bf1da1558f9860cd175eecdf7179b17611d820008268e9b`
- CertMagic dependency: v0.25.6, as locked by official Caddy go.mod/go.sum.
- Download via `go mod download -json github.com/caddyserver/caddy/v2@v2.11.9`; verify expected module checksum and zip SHA256 before extracting to owned build dir. Preserve official LICENSE and third-party notices.
- Copy `caddy-extension/https_assistant_renew.go.txt` to upstream `modules/caddytls/https_assistant_renew.go`; same package intentionally accesses fixed-version TLS internals. `.txt` avoids root `go test ./...` treating it as unrelated Go package.
- Build upstream with `go build -trimpath -o <target>/caddy[.exe] ./cmd/caddy`, GOOS/GOARCH matching release binary. Main assistant module does not depend on Caddy/CertMagic.
- Bundle enhanced `caddy` with complete release; installer should use bundled binary for this version. Existing stock Caddy remains compatible for normal gateway operation but does not expose early renewal capability.
- Expected platforms: linux-amd64, linux-arm64, windows-amd64. Within install tar use `caddy` (Linux), `caddy.exe` (Windows), alongside `https-assistant`.
- Internal admin endpoint `GET /https-assistant/renew` → `{version:1,caddy:"2.11.9",forceRenew:true}`. `POST` same endpoint `{domain}` → `{ok,domain,serial,expiresAt,message}` on actual renewal+cache switch.
- Endpoint only on existing private Caddy admin socket/loopback. App exposes authenticated own job API; never add business public route to this endpoint.
- Failure preserves cached old cert; loading new managed cert precedes retiring only captured old hashes. Original automatic renewal policy unchanged. Exact active single-domain managed certs only; no wildcard/multi-SAN/manual certificates silently altered.
