# Serverless Checklist Tracker — No Pipeline, No Problem

A tiny serverless web app: save a security checklist item in seconds, mark it
done, list it later. No servers, no CI/CD pipeline. One API, one table, three
small Lambda functions.

**Author:** Piyush Kumar, Founder & Director, RAKSHANEX TECHNOLOGIES
**Hackathon entry:** "Let the Agent Review You" — AWS Builder Center

## P0 fix — authentication + checklist membership (30 Nov 2026)

The Well-Architected Review's P0 finding — *"Require authentication and
enforce checklist membership on every API route"* — is **implemented in
this code**: a Cognito User Pool authorizer guards all three routes (401
without a token), every item carries `ownerId` (creator's Cognito sub) +
`checklistId`, lists are GSI Queries scoped to one checklist, and `PUT` is
a single conditional `UpdateItem` (existence + ownership, 404 vs 403).
Details: [DESIGN-NOTE.md](DESIGN-NOTE.md); migration plan for the live
items: [MIGRATION.md](MIGRATION.md); test evidence:
`test/auth.test.js` (20 adversarial tests).

> **Deployment status: CODE-LEVEL ONLY. The live API has NOT been
> redeployed.** The live endpoints above still run the OLD code (no
> authorizer, shared global list, full-table Scan) until `sam deploy` is
> run and the migration in [MIGRATION.md](MIGRATION.md) is executed. No
> deployment, repo push, or upload was performed as part of this fix.
> Still NOT done: deploying the new template, running the backfill, and
> updating the frontend to sign in via Cognito and send the
> `Authorization` header (it will get 401s from the redeployed API until
> that is built).

## Live deployment (verified)

| Piece | Location |
|---|---|
| Frontend (S3 static website) | http://serverless-checklist-tracker-012517218229.s3-website-us-east-1.amazonaws.com/ |
| API (API Gateway REST API, us-east-1) | https://lm1jbisu36.execute-api.us-east-1.amazonaws.com/items |
| Lambdas | `saveItem`, `listItems`, `markDone` |
| Database | DynamoDB table `ChecklistItems` (partition key `itemId`, UUID) |
| Observability | CloudWatch structured JSON logs + alarm on denied actions |

Live behaviour was probed on 16 Nov 2026 and again on 30 Nov 2026. See
[API contract](#api-contract) below.

## Honesty note — please read

> **This repository is a RECONSTRUCTION, not the original deployed source.**
> The app above is live on AWS and its behaviour was verified by probing the
> live API (16 Nov + 30 Nov 2026). The code in this repo was written afterwards
> to match that verified behaviour exactly — same routes, status codes, JSON
> shapes, and error messages. It is **not** claimed to be the original source
> that was deployed, and no deployment, metric, or test result is claimed here
> that was not actually observed. The design doc the reconstruction follows is
> `../weekend-challenge-project-draft.md` (in the parent workspace folder, not
> in this repo). Where the draft and the live API disagree, the live API wins —
> see [Divergences](#divergences-from-the-design-draft) below.

## Architecture

```
Browser (S3 static page)
   │  POST /items · GET /items · PUT /items/{id}
   ▼
API Gateway REST API  — Cognito User Pool authorizer on all 3 routes
│                       (401 without a valid ID token), request validation
│                       (JSON body required, title: non-empty string,
│                       < 200 chars), throttling (100 req/s, burst 50)
│                       Handlers re-check authorizer claims (defence in depth)
   ├─► saveItem  ── PutItem + GSI Query (membership) ──► DynamoDB ChecklistItems
   ├─► listItems ── Query ChecklistIndex GSI ──────────► DynamoDB ChecklistItems
   └─► markDone  ── conditional UpdateItem ────────────► DynamoDB ChecklistItems
CloudWatch: structured JSON logs (correlation ID, route, outcome)
            + alarm on denied actions
```

Each Lambda has its own least-privilege IAM role (see `infra/template.yaml`):
`saveItem` can only `dynamodb:PutItem` (+ `Query` on the GSI for the
membership check); `listItems` can only `dynamodb:Query` on the GSI;
`markDone` can only `dynamodb:GetItem` + `UpdateItem` — all scoped to the
single `ChecklistItems` table. No function can delete. No secrets or
credentials exist anywhere in this code; permissions come from IAM
execution roles only.

## API contract

Base URL: `https://lm1jbisu36.execute-api.us-east-1.amazonaws.com/items`

| Method | Request | Success | Error |
|---|---|---|---|
| `POST /items` | `{"title": "Give this Lambda a least-privilege IAM role"}` (optional `checklistId`; defaults to your personal checklist) | `201 {"id": "6c444b61-501b-400c-95d5-9e80c145f29f", "done": false, "created_at": 1794782089}` | `400 {"error": "title is required"}` for empty/missing title; `400` for title ≥ 200 chars or malformed/missing JSON body; `401` without a valid token; `403` if `checklistId` belongs to another user |
| `GET /items` | — (optional `?checklistId=`; defaults to your personal checklist) | `200 {"items": [...]}` newest first; empty checklist → `200 {"items": []}` | `401` without a valid token; `403` for another user's checklist |
| `PUT /items/{id}` | `{"done": true}` (optional `checklistId` in query or body) | `200` — item returned with `"done": true` | `404 {"error": "item not found"}` for unknown id; `400` if `done` is not a boolean; `401` without a valid token; `403` if the item belongs to another user or checklist |
| any other route (e.g. `DELETE /items`) | — | — | `404` |

Notes on the exact shapes (verified live):

- Item fields are `id`, `title`, `done`, `created_at` — **snake_case**
  `created_at`, an **epoch-seconds** number (e.g. `1794782089`), and a boolean
  `done`. There is no `status` string in the API response.
- `POST {"title": ""}` is rejected with `400 {"error": "title is required"}`.
  API Gateway validation rejects it before Lambda runs; the handler validates
  again defensively.
- Authenticated callers only: every route requires a valid Cognito ID token
  in the `Authorization` header. Without one the gateway returns `401
  {"message": "Unauthorized"}`; the handlers themselves return `401
  {"error": "unauthorized"}` if invoked without verified claims.
- `checklistId` is an opaque string (max 128 chars). It is only ever passed
  to DynamoDB as an expression attribute value, so injection-style content
  cannot change a query. When omitted, the caller's personal checklist is
  used (id = their Cognito `sub`). A checklist is single-owner in v1: the
  first writer claims it; anyone else gets 403. See
  [DESIGN-NOTE.md](DESIGN-NOTE.md).

## Project layout

```
project/
├── src/
│   ├── handlers/
│   │   ├── saveItem.js    # POST /items (owner-stamped, membership-checked)
│   │   ├── listItems.js   # GET /items (GSI Query, newest first)
│   │   └── markDone.js    # PUT /items/{id} (single conditional UpdateItem)
│   ├── lib/
│   │   └── common.js      # shared: validation, JSON responses, logging, DynamoDB client, auth helpers
│   ├── router.js          # mirrors API Gateway routing + authorizer (for local tests only)
│   └── frontend/
│       └── index.html     # static page: form + list, calls the live API (no sign-in yet — see P0 fix note)
├── infra/
│   └── template.yaml      # AWS SAM: Cognito + API + 3 Lambdas + DynamoDB (+GSI) + S3 + CloudWatch alarm
├── test/
│   ├── handlers.test.js   # 16 unit tests, mocked DynamoDB (authenticated callers)
│   ├── auth.test.js       # 20 auth/membership/adversarial tests, mocked DynamoDB
│   └── mockClient.js      # in-memory DocumentClient mock (Query + conditional Update)
├── DESIGN-NOTE.md         # P0 fix design decisions (GSI vs composite key, 403-vs-404, transport)
├── MIGRATION.md           # plan for moving live items to ownerId/checklistId (NOT yet run)
├── KNOWN-WEAKNESSES.md    # weaknesses present in the "before" state (for the review)
├── README.md
└── LICENSE                # Apache-2.0
```

## Run the tests

```bash
npm install
npm test
```

36 tests, mocked DynamoDB — no AWS credentials or network needed. They prove:
201 on valid POST, 400 on empty/missing/whitespace/oversized title, GET
newest-first, `{"items": []}` on an empty checklist, PUT done toggle (both
directions), 404 for unknown id, 400 for non-boolean `done`, and 404 for
unknown routes (`DELETE /items`) — all as authenticated callers — plus the
P0 evidence in `test/auth.test.js`: 401 for anonymous requests on all three
routes (router and handlers), 401 for missing/tampered `sub` claims, 403
for cross-user read/write, 403 for forged/mismatched `checklistId`,
injection-style checklistIds treated as opaque strings with no
cross-access, deny-by-default for pre-migration legacy rows, and the full
authenticated create → list → mark-done flow.

## Deploy

> **Not done.** The live API still runs the old code (see the P0 fix note
> at the top). Deploying requires AWS SAM CLI and AWS credentials (the
> deployer's own — nothing is stored in this repo), plus the migration in
> [MIGRATION.md](MIGRATION.md) and a frontend sign-in update. Nothing in
> this fix was deployed, pushed, or uploaded.

```bash
sam build --template infra/template.yaml
sam deploy --guided
# then upload the frontend:
aws s3 sync src/frontend/ s3://<FrontendBucketName>/
```

The deployed stack was originally put up by zip upload from a laptop, not by
SAM — this template reconstructs the same stack as code so it can be reviewed
and redeployed reproducibly.

## Divergences from the design draft

The draft (`weekend-challenge-project-draft.md`) describes two Lambdas and two
routes. The live API has a third: `PUT /items/{id}` (`markDone`), so the
reconstruction includes it. The draft also names the item fields `status` /
`createdAt` / `updatedAt`; the live API returns `done` (boolean) and
`created_at` (epoch seconds). The code stores `itemId`, `title`, `done`,
`createdAt`, `updatedAt` in DynamoDB and exposes only
`id` / `title` / `done` / `created_at` — matching the live responses exactly.

## Known weaknesses

Deliberately **not** fixed in this snapshot — the review workstream needs the
"before" state. See [KNOWN-WEAKNESSES.md](KNOWN-WEAKNESSES.md). **Exception:**
the P0 items (#1, #2, #5, #9) are fixed in code as of 30 Nov 2026 — see the
P0 fix note at the top and [DESIGN-NOTE.md](DESIGN-NOTE.md). They are marked
fixed in [KNOWN-WEAKNESSES.md](KNOWN-WEAKNESSES.md); the remaining items
are still open, and the fix is not yet deployed to the live API.

## License

Apache-2.0. See [LICENSE](LICENSE).
