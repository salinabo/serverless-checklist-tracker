# KNOWN-WEAKNESSES.md — the "before" state, with the P0 fix marked

These weaknesses were present in the deployed app / design **as they
existed**, and were deliberately NOT fixed in the original snapshot. They
are the review workstream's starting material. Nothing here contradicts
the verified live behaviour (probed 16 Nov + 30 Nov 2026); each item is
either in the design doc, visible in the live API's responses, or a direct
consequence of them.

**Update 30 Nov 2026 — P0 FIXED IN CODE (not yet deployed):** items 1, 2, 5
and 9 below are fixed in this repo by the Cognito authorizer +
checklist-membership change (see DESIGN-NOTE.md, test/auth.test.js). The
**live API still runs the old code** — until `sam deploy` + the
[MIGRATION.md](MIGRATION.md) backfill run, the live weaknesses remain real.
All other items are still open.

## 1. ✅ FIXED IN CODE (30 Nov 2026) — No authentication or authorisation
- **Before:** `POST /items`, `GET /items`, and `PUT /items/{id}` accepted
  requests from anyone on the internet. No API key, no Cognito authoriser,
  no signed request, no login of any kind.
- **Fix:** a Cognito User Pool authorizer (`CognitoAuthorizer` in
  `infra/template.yaml`) is required on all three routes — the gateway
  rejects unauthenticated requests with 401 before Lambda runs — and every
  handler re-checks `event.requestContext.authorizer.claims.sub` (defence
  in depth; `src/router.js` mirrors the gateway's 401). Proven by
  `test/auth.test.js` (anonymous → 401 on all routes, direct handler calls
  included; missing/tampered `sub` → 401).
- **Residual:** self sign-up is open (anyone can create an account) —
  intentional, because auth is not the authorisation boundary (membership
  is). The gateway's own 401 body is `{"message": "Unauthorized"}` while
  the handler-level body is `{"error": "unauthorized"}`.

## 2. ✅ FIXED IN CODE (30 Nov 2026) — No per-user isolation
- **Before:** items carried no owner/user field; one shared global list.
- **Fix:** every item carries `ownerId` (creator's Cognito `sub`) +
  `checklistId`. `listItems` Queries the `ChecklistIndex` GSI by
  checklistId and refuses (403) a checklist containing anyone else's
  items; `saveItem` refuses (403) to write into another user's checklist;
  `markDone` is a single conditional `UpdateItem` requiring existence +
  ownership (403 for another user's item, 404 only when the id does not
  exist at all). Proven by `test/auth.test.js` (cross-user read/write,
  forged/mismatched checklistId, injection-style checklistIds as opaque
  strings, legacy rows denied by default).
- **Residual:** v1 checklists are single-owner (membership is derived from
  ownership; no membership table, no sharing). An empty checklist cannot
  be distinguished from a forged empty one (both return `[]` — neither
  leaks anything). The `POST` membership pre-check has a first-claim race
  (see DESIGN-NOTE.md). Pre-migration legacy rows are unreachable until
  the [MIGRATION.md](MIGRATION.md) backfill runs.

## 3. CORS `Access-Control-Allow-Origin: *`
- Every Lambda response (and the API Gateway 4xx/5xx gateway responses) allow
  any origin. Any website can call this API from a visitor's browser.

## 4. No input sanitisation beyond length checks
- Validation is only: title is a non-empty string under 200 characters.
- There is no sanitisation/escaping of the title. The frontend inserts titles
  with `textContent` (safe), but any other consumer rendering `title` as HTML
  would be exposed to stored XSS. Titles are also never trimmed on write
  beyond the whitespace-only check — `"  x  "` is stored verbatim.

## 5. ✅ FIXED IN CODE (30 Nov 2026) — `listItems` uses a full-table Scan
- **Before:** `GET /items` scanned the entire table and sorted in Lambda.
  No pagination (`Limit`, `LastEvaluatedKey`), no GSI, no query by anything.
- **Fix:** `GET /items` is now a Query on the `ChecklistIndex` GSI by
  `checklistId` (cost scales with the checklist, not the table); the
  `Scan` permission is removed from the `listItems` role.
- **Residual:** still no pagination (`Limit`/`LastEvaluatedKey`); GSI reads
  are eventually consistent (a just-created item can take ~a second to
  appear in a list).

## 6. No rate limiting per client — throttling is global only
- API Gateway throttling is set at the stage level (100 req/s, burst 50).
  There is no per-API-key/per-IP usage plan, so one abusive client can
  consume the whole budget and throttle everyone else.

## 7. S3 website bucket is publicly readable, plain HTTP
- The frontend bucket allows public `s3:GetObject` and is served over plain
  HTTP (`s3-website-us-east-1.amazonaws.com`). No CloudFront, no HTTPS, no
  WAF, no bucket encryption requirement stated. The API itself is HTTPS, but
  the page that calls it is not.

## 8. No DELETE — items can never be removed
- There is no delete route and no Lambda has delete permission. Spam or
  abusive items can only be removed by someone with direct DynamoDB console
  access. (This is also a least-privilege *strength* for the Lambdas — listed
  here because the operational consequence is real.)

## 9. ✅ FIXED IN CODE (30 Nov 2026) — `markDone` is a two-step read-then-write
- **Before:** `markDone` did `GetItem` then `UpdateItem` with no
  `ConditionExpression`. Two concurrent PUTs could interleave (last writer
  wins); the pre-check 404 was not atomic with the write.
- **Fix:** one conditional `UpdateItem` —
  `attribute_exists(itemId) AND ownerId = :ownerId [AND checklistId =
  :checklistId]` — evaluated atomically with the write. The remaining
  `GetItem` runs only *after* a failed condition, to classify 404 vs 403
  for the status code; it does not gate the write, so the race is gone.
  Proven by `test/auth.test.js` (cross-user PUT → 403 with the item
  unchanged in the store).

## 10. Error responses leak nothing — but 500s are generic by design
- (Not a weakness, recorded for completeness.) Handler 500s return a generic
  `{"error": "failed to ..."}` without internals. The CloudWatch alarm only
  watches the `saveItem` log group for denied actions; denied actions on
  `listItems`/`markDone` have no metric filter.

## 11. Timestamps are epoch seconds with no timezone/format contract
- `created_at` is a bare epoch-seconds integer. Clients must know to interpret
  it as seconds (not milliseconds) — a common source of off-by-1000x bugs.
  There is also no `updated_at` in the API response even though it is stored.

## 12. No validation of `done` at the API Gateway layer beyond "required"
- The OpenAPI model requires `done` but a non-boolean value reaches the
  Lambda, which rejects it with 400. Defence in depth would reject it at the
  gateway (JSON Schema `type: boolean` is declared in the template, but the
  original deployed API's gateway validation for PUT was not verified live).
