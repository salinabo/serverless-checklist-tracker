# MIGRATION.md — moving the live items to the P0 data model (30 Nov 2026)

Status: **PLAN ONLY. No migration has been run.** The live API has not been
redeployed, no items have been touched, and no migration script exists yet.
This document describes exactly what must happen at deploy time so the
existing live items move to the new model with no data loss.

## 1. What exists today (live, verified 30 Nov 2026)

- DynamoDB table `ChecklistItems`, partition key `itemId` only.
- Every live item has `{itemId, title, done, createdAt, updatedAt}` and
  **no `ownerId`, no `checklistId`**. The live API was public: anyone could
  have written any item, so no owner can be inferred from the data.
- The live API is still the OLD code (no authorizer, full-table Scan).
  This migration only takes effect when the new template is deployed.

## 2. Why no data loss is possible by construction

- **The table key does not change.** `itemId` stays the HASH key (see
  DESIGN-NOTE.md — this is why the GSI design was chosen). The new model
  only *adds* attributes (`ownerId`, `checklistId`) and *adds* a GSI.
  Nothing is deleted, renamed, or re-keyed.
- **The new attributes are additive.** Backfilling an item means setting
  two new attributes on the existing row; `title`, `done`, `createdAt`,
  `updatedAt` are never rewritten.
- **Until an item is backfilled it is not deleted or exposed** — it is
  simply unreachable through the new API (see §4). It stays in the table,
  intact, until the backfill reaches it.

## 3. Deploy order

1. **Back up first.** Export the table before touching it — DynamoDB
   point-in-time recovery is already enabled on the table, and on deploy day
   take an explicit on-demand backup (AWS console or `aws dynamodb
   create-backup`) plus a JSON export of a full Scan. Keep the export file;
   it is the rollback source of truth.
2. **Deploy the new template** (`sam build && sam deploy --guided`).
   CloudFormation adds the `ChecklistIndex` GSI to the existing table in
   place (backfill is asynchronous and takes minutes on a small table) and
   creates the Cognito User Pool + Client and the authorizer. No table
   replacement happens.
3. **Wait for the GSI to become ACTIVE** before running the backfill, so
   backfilled rows are indexed immediately.
4. **Run the backfill** (a script to be written at deploy time — it does
   not exist yet; the steps below are its specification):
   - Scan the table (paginated; the table is small).
   - For each item **without** `ownerId`:
     - Set `ownerId` and `checklistId` to the deployer's chosen values
       (see §5), with a condition that `ownerId` does not already exist —
       so the script is **idempotent and safe to re-run**.
     - Log every updated `itemId`; on any failure, stop and report — do
       not skip silently.
   - Verify afterwards: Scan the table and confirm zero items lack
     `ownerId`/`checklistId`, and Query the GSI for the target checklist
     and confirm the count matches the pre-migration item count.
5. **Verify the API** as the deployer's own Cognito user: `POST` a test
   item, `GET` the checklist, `PUT` it done, and confirm a second test
   user gets 401 without a token and 403 on the first user's checklist.
6. **Update the frontend** to sign in via Cognito and send the
   `Authorization` header (not built yet — see README.md). Until then the
   redeployed API returns 401 to the current frontend.

## 4. Behaviour of un-migrated (legacy) items

If the template is deployed *before* the backfill runs, legacy items are
in a safe limbo — present in the table, invisible through the API:

- `GET /items` never returns them: they have no `checklistId`, so they are
  not in the GSI, and the list is a GSI Query, not a Scan.
- `PUT /items/{id}` on a legacy item returns **403**, not 404: the item
  exists, but the conditional `UpdateItem` requires `ownerId = :ownerId`
  and the row has no `ownerId`, so the condition fails and the
  post-failure probe finds the row → 403. Deny by default.
- This is proven by tests in `test/auth.test.js` ("pre-migration legacy
  item …").

## 5. The one decision only the deployer (Piyush Kumar) can make

Legacy items have no owner. They must move to **one explicit checklist
owned by one explicit Cognito user** — they cannot stay ownerless, and
their ownership cannot be guessed. The choice is the deployer's, to be
recorded here at deploy time:

- **Recommended:** the deployer's own account — `ownerId` = the deployer's
  Cognito `sub`, `checklistId` = `legacy-import` (an explicit, named
  checklist, not the personal default). That keeps every pre-existing item
  visible to exactly one person (the founder) and makes the import
  auditable: the GSI Query for `legacy-import` must return exactly the
  pre-migration item count.
- **Alternative:** a dedicated import-only Cognito user whose credentials
  are held by the deployer. Same audit property, more moving parts.
- **Not acceptable:** assigning them to a made-up `ownerId` nobody holds
  (items would be permanently unreachable — silent data loss in practice),
  or deleting them.

Do not invent an owner. If the deployer has not named one, deploy the
template but **do not run the backfill** — the items stay safe in limbo
(§4) until the decision is made.

## 6. Rollback

- **Before the backfill:** redeploy the previous template (or remove the
  authorizer/GSI). The added attributes do not exist yet, so the old code
  works unchanged.
- **After the backfill:** the old code still works — it ignores the extra
  attributes and its Scan returns the same rows. Removing the authorizer
  restores the old public behaviour (not recommended). The on-demand
  backup / JSON export from step 1 is the restore source if anything goes
  wrong during the backfill itself.
