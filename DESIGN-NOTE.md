# Design note — P0 fix: authentication + checklist membership (30 Nov 2026)

Fixes review finding P0: *"Require authentication and enforce checklist
membership on every API route."* Code-level only — the live API has NOT been
redeployed; see README.md deployment status.

## Decision 1 — GSI on `checklistId`, table key unchanged

**Chosen:** keep `itemId` as the table's HASH key; add a Global Secondary
Index `ChecklistIndex` (HASH `checklistId`, Projection `ALL`).
`listItems` Queries that GSI; `saveItem` Queries it for the membership
pre-check; `markDone` keeps working on the base-table key.

**Rejected alternative:** composite key (`checklistId` HASH + `itemId`
RANGE). It is the cleaner model on paper (scoping enforced by the key
itself, no index cost, strongly consistent Query), but it fails on the
deploy reality of this project:

1. **It requires replacing the live table.** A key change cannot be applied
   to an existing DynamoDB table — the data would have to be moved to a new
   table. A GSI is added to the live table in place, with zero downtime and
   no data move. See MIGRATION.md.
2. **It needs a second index anyway.** `markDone` must return 404 for a
   missing item and 403 for an item in another checklist. With a composite
   key, an item is only addressable as (`checklistId`, `itemId`), so
   distinguishing "no such item" from "exists under another checklist"
   needs an `itemId`-only lookup — i.e. a GSI on `itemId`. The composite
   design ends up with one index too, plus a table replacement.
3. **The GSI design keeps `itemId` globally addressable**, so the 404/403
   probe is a plain `GetItem` on the base table — no extra index, no scan.

**Accepted trade-offs of the GSI design:**

- GSI reads are **eventually consistent**: a just-created item can take
  ~a second to appear in `GET /items`. Acceptable for a checklist; the
  write path (`PUT`) is strongly consistent on the base table.
- A GSI costs a little extra (storage + replicated writes). Negligible at
  this scale (PAY_PER_REQUEST, tiny table).
- The key no longer *structurally* enforces scoping — scoping is enforced
  by handler logic (owner checks + conditional writes). That is why the
  conditional `UpdateItem` and the owner checks exist and are tested.

## Decision 2 — membership is derived from ownership

There is no membership table. A user "belongs to" a checklist if they own
items in it (`ownerId` = their Cognito `sub`). Consequences, all deliberate:

- **v1 checklists are single-owner.** The first writer claims a checklist;
  anyone else gets 403 on it. Sharing a checklist needs a membership store
  (future work, not invented here).
- **Empty checklists are unprovable.** `GET` on a checklist with no items
  returns `200 {"items": []}` — an empty own checklist and a forged empty
  checklistId are indistinguishable, and neither leaks anything.
- **`POST` membership check has a first-claim race.** Two users racing to
  claim the same empty checklist can both pass the pre-check. The hard
  guarantee is unaffected: every item is stamped with its creator's `sub`,
  and no user can *read or modify* another user's items — that is enforced
  atomically by the conditional write / owner checks, not by the pre-check.

## Decision 3 — checklistId transport

| Route | Where | Default |
|---|---|---|
| `POST /items` | JSON body `checklistId` | caller's `sub` (personal checklist) |
| `GET /items` | query string `?checklistId=` | caller's `sub` |
| `PUT /items/{id}` | query string, or body `checklistId` (optional) | no checklist condition — `ownerId` check only |

Defaults keep the old call shapes working for authenticated callers
(`POST {"title": ...}` and `GET /items` with no extra fields). `PUT`
needs no checklistId at all because the item is addressed by id and
ownership is checked on the item itself; supplying one adds an extra
`checklistId = :checklistId` term to the condition, which is how a forged
checklistId on `PUT` is caught (403).

## Decision 4 — status-code rule (deny by default)

- No verified identity (`requestContext.authorizer.claims.sub` missing,
  empty, or not a string) → **401** `{"error": "unauthorized"}` — at the
  gateway (authorizer) and again in every handler and in the router.
  (The gateway's own 401 body is `{"message": "Unauthorized"}`; the
  handler-level body uses this codebase's `{"error": ...}` shape.)
- Item id does not exist at all → **404** `{"error": "item not found"}`.
- Item exists but `ownerId` is not the caller (or `checklistId` mismatches
  a supplied one) → **403** `{"error": "forbidden"}`. This includes
  pre-migration legacy rows, which have no `ownerId` at all: they fail the
  condition and are denied, never exposed.
- `markDone` decides with **one conditional `UpdateItem`**:
  `attribute_exists(itemId) AND ownerId = :ownerId [AND checklistId =
  :checklistId]`. A failed condition is classified afterwards with a single
  `GetItem` (404 vs 403) — the probe only picks the status code, it does
  not gate the write, so the old GetItem-then-write race is gone.

## Decision 5 — checklistIds are opaque strings

`checklistId` (and `title`) are only ever passed to DynamoDB as expression
attribute *values*, never interpolated into an expression string. An
injection-style value (`checklist-b' OR '1'='1`, `...; DROP TABLE ...`)
therefore cannot change the query — it matches no checklist (or names a
new, empty one owned by the caller). Proven by tests in
`test/auth.test.js`. Validation enforces only type + length (≤ 128 chars).

## What this does NOT do

- No per-user rate limiting (global stage throttling only — weakness #6,
  still open).
- CORS is still `*` (weakness #3, still open).
- No DELETE route (weakness #8, still open).
- The frontend does not sign in yet and sends no `Authorization` header —
  it will get 401s from the redeployed API until that is built.
- Self sign-up is open: anyone can create a Cognito account. That is
  intentional — authentication is not the authorisation boundary here;
  membership enforcement is.
