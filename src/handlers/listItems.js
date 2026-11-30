// listItems — GET /items
// P0 fix (30 Nov 2026): Cognito authentication + checklist-scoped listing.
//   - Anonymous requests are rejected by the API Gateway authorizer (401)
//     and again here, defence in depth.
//   - The full-table Scan is gone. The list is a Query on the
//     ChecklistIndex GSI by checklistId: checklistId comes from the
//     ?checklistId= query string and defaults to the caller's own sub
//     (their personal checklist).
//   - Membership is derived from ownership: if any item in the checklist is
//     owned by someone else, the whole list is refused (403) and nothing is
//     returned — a caller never sees another user's items, not even titles.
//     A checklist with no items returns {"items": []}; an empty/nonexistent
//     checklist is indistinguishable from a forged empty one, and neither
//     leaks anything.
//   - GSI reads are eventually consistent in DynamoDB: a just-created item
//     can take ~a second to appear here. See DESIGN-NOTE.md.
// Verified live behaviour (16 Nov + 30 Nov 2026), preserved for
// authenticated callers:
//   GET /items -> 200 {"items": [...]}, newest first.
//   Empty table -> 200 {"items": []} (not an error).
// Each item: {"created_at": <epoch seconds>, "done": <bool>, "id": "<uuid>", "title": "..."}.
// IAM: this function may ONLY dynamodb:Query on the ChecklistIndex GSI.
// No Scan, no write, no delete.
'use strict';

const { QueryCommand } = require('@aws-sdk/lib-dynamodb');
const {
  TABLE_NAME, getDocClient, toPublicItem, log, jsonResponse,
  getCallerSub, resolveChecklistId,
} = require('../lib/common');

const CHECKLIST_INDEX = 'ChecklistIndex';

async function handler(event) {
  const sub = getCallerSub(event);
  if (!sub) {
    log(event, 'GET /items', 'error', { reason: 'unauthorized' });
    return jsonResponse(401, { error: 'unauthorized' });
  }

  const { checklistId, error: checklistError } = resolveChecklistId(event, null, sub);
  if (checklistError) {
    log(event, 'GET /items', 'error', { reason: checklistError });
    return jsonResponse(400, { error: checklistError });
  }

  let rows;
  try {
    const result = await getDocClient().send(new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: CHECKLIST_INDEX,
      KeyConditionExpression: 'checklistId = :checklistId',
      ExpressionAttributeValues: { ':checklistId': checklistId },
    }));
    rows = result.Items || [];
  } catch (err) {
    log(event, 'GET /items', 'error', { reason: 'Query failed', error: err.name });
    return jsonResponse(500, { error: 'failed to list items' });
  }

  // Deny by default: a checklist containing anyone else's items is not
  // the caller's. Refuse the whole list rather than filtering silently —
  // filtering would confirm the checklist exists and how many foreign
  // items it holds.
  const foreign = rows.some((row) => row.ownerId !== sub);
  if (foreign) {
    log(event, 'GET /items', 'error', { reason: 'forbidden checklist', checklistId });
    return jsonResponse(403, { error: 'forbidden' });
  }

  // Newest first by creation time.
  rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  log(event, 'GET /items', 'success', { count: rows.length, checklistId });
  return jsonResponse(200, { items: rows.map(toPublicItem) });
}

module.exports = { handler };
