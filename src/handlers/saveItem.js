// saveItem — POST /items
// P0 fix (30 Nov 2026): Cognito authentication + checklist membership.
//   - Anonymous requests are rejected by the API Gateway authorizer (401)
//     and again here, defence in depth (the Lambda can be invoked directly).
//   - Every item is stamped ownerId = caller's Cognito sub and checklistId.
//     checklistId comes from the JSON body and defaults to the caller's own
//     sub (their personal checklist). It is an opaque string, never
//     interpolated into any expression.
//   - Membership is derived from ownership: if the named checklist already
//     holds items owned by someone else, the write is refused (403). An
//     empty/nonexistent checklist is claimed by its first writer.
//     (TOCTOU note: two users racing to claim the same empty checklist can
//     both pass the check — see DESIGN-NOTE.md. The hard guarantee is that
//     no user can read or modify another user's items, enforced by the
//     conditional writes/owner checks on every route.)
// Verified live behaviour (16 Nov + 30 Nov 2026), preserved for
// authenticated callers:
//   POST {"title": "Give this Lambda a least-privilege IAM role"}
//     -> 201 {"id": "<uuid>", "done": false, "created_at": 1794782089}
//   POST {"title": ""} -> 400 {"error": "title is required"}
//     (rejected by API Gateway validation; Lambda never runs)
// IAM: this function may ONLY dynamodb:PutItem on ChecklistItems plus
// dynamodb:Query on the ChecklistIndex GSI (membership pre-check).
'use strict';

const { randomUUID } = require('node:crypto');
const { PutCommand, QueryCommand } = require('@aws-sdk/lib-dynamodb');
const {
  TABLE_NAME, getDocClient, toPublicItem, nowEpochSeconds,
  log, jsonResponse, validateTitle, parseJsonBody,
  getCallerSub, resolveChecklistId,
} = require('../lib/common');

const CHECKLIST_INDEX = 'ChecklistIndex';

async function handler(event) {
  const sub = getCallerSub(event);
  if (!sub) {
    log(event, 'POST /items', 'error', { reason: 'unauthorized' });
    return jsonResponse(401, { error: 'unauthorized' });
  }

  const { data, error: parseError } = parseJsonBody(event);
  if (parseError) {
    log(event, 'POST /items', 'error', { reason: parseError });
    return jsonResponse(400, { error: parseError });
  }

  const titleError = validateTitle(data.title);
  if (titleError) {
    log(event, 'POST /items', 'error', { reason: titleError });
    return jsonResponse(400, { error: titleError });
  }

  const { checklistId, error: checklistError } = resolveChecklistId(event, data, sub);
  if (checklistError) {
    log(event, 'POST /items', 'error', { reason: checklistError });
    return jsonResponse(400, { error: checklistError });
  }

  const client = getDocClient();

  // Membership check: the named checklist must not already belong to
  // someone else. Any item in it with a different ownerId denies the write.
  try {
    const result = await client.send(new QueryCommand({
      TableName: TABLE_NAME,
      IndexName: CHECKLIST_INDEX,
      KeyConditionExpression: 'checklistId = :checklistId',
      ExpressionAttributeValues: { ':checklistId': checklistId },
      ProjectionExpression: 'ownerId',
    }));
    const foreign = (result.Items || []).some((row) => row.ownerId !== sub);
    if (foreign) {
      log(event, 'POST /items', 'error', { reason: 'forbidden checklist', checklistId });
      return jsonResponse(403, { error: 'forbidden' });
    }
  } catch (err) {
    log(event, 'POST /items', 'error', { reason: 'membership check failed', error: err.name });
    return jsonResponse(500, { error: 'failed to save item' });
  }

  const now = nowEpochSeconds();
  const item = {
    itemId: randomUUID(),
    ownerId: sub,
    checklistId,
    title: data.title,
    done: false,
    createdAt: now,
    updatedAt: now,
  };

  try {
    await client.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: item,
    }));
  } catch (err) {
    log(event, 'POST /items', 'error', { reason: 'PutItem failed', error: err.name });
    return jsonResponse(500, { error: 'failed to save item' });
  }

  log(event, 'POST /items', 'success', { itemId: item.itemId, checklistId });
  return jsonResponse(201, toPublicItem(item));
}

module.exports = { handler };
