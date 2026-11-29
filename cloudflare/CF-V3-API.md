# Cloudflare v0.3 API contract

All paths below are relative to `/api`, use the existing `{data}` / `{error:{message}}` envelope, and require the management-host authenticated session. Mutations require POST, same Origin and X-CSRF-Token. Native restore and backup operation locks still apply. No external email is sent.

## Onboarding and maintenance

- `POST /sites/preview {site}` → `{valid,upstreams:[{url,ok,message}],warnings}`. Validates the full draft and issues real HEAD requests to the unique default/enabled-route upstreams (8-second timeout, no redirects). Does not change DNS or save the draft. HTTP status is reported; this is reachability, not a certificate expiry check.
- `POST /sites/save-apply {site}` → 202 Job with siteId. Saves a validated draft then uses the existing durable apply engine. Existing save + apply endpoints remain supported.
- `POST /sites/:id/pause`, `/resume` → 202 Job. Pause detaches this tool's bindings; resume re-applies the draft. No business database/content is deleted.
- `POST /sites/:id/copy {name,domains}` → disabled draft Site. Copies upstream/template/routes/provider choices but no binding IDs, DNS ownership or live state.
- `POST /sites/:id/upstream {upstream}` → 202 Job. Updates the default upstream while keeping explicit path routes, then applies.
- `POST /sites/batch-check {ids}` → `{results:[{siteId,ok,checks?,message?}],job}`. 1–5 selected sites; each public domain is checked over HTTPS. Failed/disabled sites are individually reported. The task log stores actual results.

## Path routes

`Site.routes = [{id,pathPrefix,upstream,stripPrefix,enabled}]`, at most 20 entries. Prefix is `/` or a path without a trailing slash, query, percent encoding or dot-segment. Match `/api` and `/api/...`, not `/apix`. Longest prefix wins; equal lengths keep list order. No matching enabled route uses `site.upstream`. Preserve path/query by default; `stripPrefix:true` explicitly removes the matched prefix (`/` stays `/`). Yoga blocked paths are checked against both the incoming URI and the rewritten origin URI; request-size constraints remain unchanged.

Cloudflare applied upstreams must all be independent public HTTPS origins. Portable imports preserve HTTP/internal routes as editable drafts, but they must be edited before apply. Native and portable backups both include routes; native backups preserve separate applied and draft routes.

## Existing DNS migration

- `POST /sites/:id/migration/preview` → `{canMigrate,records,token,message}`. Save the draft first. Records include original TTL/proxied/comment/tags/settings. Token is server-sealed, bound to the draft, expires in 15 minutes, and is handled by the UI (no user-entered checksum).
- `POST /sites/:id/migration/confirm {token,confirm:true}` → `{ok,message,job}`. Rechecks the exact preview record set. Saves the original records durably before deletion, enables the draft and applies its Worker bindings. A failed job remains retryable through the normal apply endpoint. Multi-host migration advances one hostname per invocation, keeps one running job ID, and continues on the minute Cron; already attached hosts serve the intended upstream while later hosts wait. Failed steps stop automatic continuation until explicitly retried. Backups wait for a pending domain task to finish.
- `POST /sites/:id/migration/undo {confirm:true}` → `{ok,message}`. Detaches only the current recorded binding owned by this Worker, checks for later DNS changes, then restores original records. Response-loss retries reconcile by exact values rather than creating duplicate records. A partially completed undo is retried through this same endpoint.

Supported scope is a combined maximum of five A/AAAA/CNAME records for the site's hostnames. Existing Worker bindings (including an unrecorded binding to this Worker), unrelated record types, or DNS drift are not silently taken over. Proxied records are supported and their original proxy setting is preserved. One latest migration snapshot per site is retained; it includes every migrated hostname. Native backup includes this history. Portable cross-mode files retain a read-only `site.migration={state:"archived",sourceMode:"cloudflare",foreign:history}` reference, never an executable source-account undo. Restoring into a different Cloudflare account retains it for reference but disables DNS undo; same-account undo verifies current zone and binding ownership again.

DNS permissions: reading previews needs Zone Read and DNS Read; migration and undo additionally require DNS Edit on the relevant zone. Existing Worker binding management requires Workers Scripts Edit. Without a usable write permission the task fails explicitly and retains its checkpoint.

## Certificates

`GET /certificates` returns `[{siteId,domain,status,expiresAt,daysRemaining,checkedAt,issuer,message,managed:true,autoRenew:true,manualRenewSupported:false,manualRenewReason,dashboardUrl,retryable}]`.

The list is the union of applied and draft domains; `source` is `applied`, `draft`, or `both`. A draft domain change does not hide the old live certificate. Draft-only domains remain inactive until applied. Exact expiry timestamps, not rounded day counts, determine expired status.

The optional Zone **SSL and Certificates Read** permission enables official `/zones/:zone/ssl/certificate_packs?status=all&deploy=production` metadata. Dates come only from matching active production certificates. Wildcards match a single label. Missing permission, no matching certificate or a request error produces `expiresAt:null`, `daysRemaining:null`, `status:unknown` and an explanation; HTTPS reachability is never converted into a made-up expiry date. Certificate pages use page/per_page=50 and follow result_info across zones with a shared 35-request budget (including PATCH requests for retry). If the budget is exhausted, incomplete:true and an explicit incomplete-reading message are returned; retry does not claim full success. This leaves room for authentication, binding lookup and D1 within the free invocation limit.

`POST /certificates/:siteId/retry` retries only an existing advanced pack in `validation_timed_out` via its official PATCH endpoint (additional SSL and Certificates Edit needed). It returns a recorded Job; no retryable pack is a failed result with a specific instruction. This is **validation retry**, not early renewal. It never deletes/reorders healthy certificates, turns off Universal SSL, buys ACM or enables paid resources. Normal automatic renewal stays managed by Cloudflare. There is no general safe early-renew API for all Workers/Universal certificates, so the UI must show the unsupported reason and Cloudflare dashboard link rather than claim success.

Sources:
- https://developers.cloudflare.com/api/resources/ssl/subresources/certificate_packs/methods/list/
- https://developers.cloudflare.com/ssl/edge-certificates/advanced-certificate-manager/api-commands/
- https://developers.cloudflare.com/workers/configuration/routing/custom-domains/

## Pre-restore copy

- `GET /backup/recovery-before` → `{available,createdAt?,size?,includesSecrets?}`.
- `GET /backup/recovery-before/download` → the decrypted native JSON attachment, authenticated, `Cache-Control:no-store`.
- `POST /backup/recovery-before/inspect` → existing backup-inspect fields and checksum.
- Confirmation may download the file and reuse existing upload/inspect/restore, or `POST /backup/recovery-before/restore {confirm:true,checksum}`.

The server loads a fixed copy before native restoration replaces recoveryBefore with the new pre-rollback snapshot. The same native reconciliation, credentials re-encryption, automatic schedule pause, applied/draft separation and session invalidation all apply. Native restoration may take multiple invocations; the UI must display pending/resume rather than report complete early. Download/inspect remains available during recovery, but a second restore cannot overlap a live recovery. The backup contains credentials and requires authenticated access.

## Validation

74 full-suite Node regression tests, TypeScript check, and real Wrangler dry-run passed before the final pagination fix. The affected v0.3 suite then passed 22 targeted tests, including three new pagination regressions; the repository now contains 77 Node tests. Tests include DNS drift and lost DELETE/PUT/POST responses; foreign binding refusal; route native/portable round trips; authenticated rollback and session invalidation; re-encryption under a new application key; certificate permission failure and failed-only validation retry; copy without ownership; real per-site batch-result mapping. These are isolated transport tests, not a deployment to a real Cloudflare account or a free-plan CPU benchmark. Real local workerd/D1 integration additionally passed 24 API checks, including native restore and rollback with session invalidation. Receipt: `.local/evidence/cf-v3-smoke.json`. No real Cloudflare DNS mutations were made.