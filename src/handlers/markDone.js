// markDone — PUT /items/{id}
// P0 fix (30 Nov 2026): Cognito authentication + checklist membership,
// enforced by ONE conditional UpdateItem.
//   - Anonymous requests are rejected by the API Gateway authorizer (401)
//     and again here, defence in depth.
//   - The old racy GetItem-then-unconditional-UpdateItem is gone. The write
//     itself is conditional: it succeeds only if the item exists AND
//     ownerId is the caller's Cognito sub (and, when the caller supplies a
//     checklistId in the query string or body, checklistId matches too).
//     Two concurrent PUTs can no longer interleave past the check — the
//     condition is evaluated atomically with the write.
//   - 404 vs 403: a failed condition means either "no such item" or "not
//     yours". Only after the write has already failed, a single GetItem by
//     id classifies the outcome for the status code — it does not gate the
//     write, so it cannot reintroduce the race. Missing item -> 404
//     {"error": "item not found"}; existing item owned by someone else (or
//     in another checklist) -> 403 {"error": "forbidden"}. Deny by default:
//     legacy items with no ownerId at all fail the condition -> 403.
// Verified live behaviour (30 Nov 2026), preserved for authenticated
// callers:
//   PUT /items/{id} {"done": true} -> 200, item returned with "done": true.
//   Unknown id -> 404 {"error": "item not found"}.
// IAM: this function may ONLY dynamodb:GetItem + dynamodb:UpdateItem
// on ChecklistItems. (GetItem is now only the post-failure classifier, not
// a pre-write check. No Delete permission anywhere.)
'use strict';

const { GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const {
  TABLE_NAME, getDocClient, toPublicItem, nowEpochSeconds,
  log, jsonResponse, parseJsonBody,
  getCallerSub, validateChecklistId,
} = require('../lib/common');

async function handler(event) {
  const sub = getCallerSub(event);
  if (!sub) {
    log(event, 'PUT /items/{id}', 'error', { reason: 'unauthorized' });
    return jsonResponse(401, { error: 'unauthorized' });
  }

  const id = event && event.pathParameters && event.pathParameters.id;
  if (!id) {
    log(event, 'PUT /items/{id}', 'error', { reason: 'missing id' });
    return jsonResponse(400, { error: 'id is required' });
  }

  const { data, error: parseError } = parseJsonBody(event);
  if (parseError) {
    log(event, 'PUT /items/{id}', 'error', { reason: parseError });
    return jsonResponse(400, { error: parseError });
  }
  if (typeof data.done !== 'boolean') {
    log(event, 'PUT /items/{id}', 'error', { reason: 'done must be a boolean' });
    return jsonResponse(400, { error: 'done must be a boolean' });
  }

  // Optional checklist scope: query string wins, body is accepted too.
  // When supplied it must match the item's checklistId as well as its owner.
  const suppliedChecklistId = (event && event.queryStringParameters
    && event.queryStringParameters.checklistId) || data.checklistId || null;
  if (suppliedChecklistId !== null) {
    const checklistError = validateChecklistId(suppliedChecklistId);
    if (checklistError) {
      log(event, 'PUT /items/{id}', 'error', { reason: checklistError });
      return jsonResponse(400, { error: checklistError });
    }
  }

  const client = getDocClient();

  const expressionAttributeNames = { '#done': 'done', '#updatedAt': 'updatedAt' };
  const expressionAttributeValues = {
    ':done': data.done,
    ':updatedAt': nowEpochSeconds(),
    ':ownerId': sub,
  };
  let conditionExpression = 'attribute_exists(itemId) AND ownerId = :ownerId';
  if (suppliedChecklistId !== null) {
    conditionExpression += ' AND checklistId = :checklistId';
    expressionAttributeValues[':checklistId'] = suppliedChecklistId;
  }

  let updated;
  try {
    const result = await client.send(new UpdateCommand({
      TableName: TABLE_NAME,
      Key: { itemId: id },
      UpdateExpression: 'SET #done = :done, #updatedAt = :updatedAt',
      ConditionExpression: conditionExpression,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: 'ALL_NEW',
    }));
    updated = result.Attributes;
  } catch (err) {
    if (err && err.name === 'ConditionalCheckFailedException') {
      // The write was refused atomically. Classify for the status code:
      // missing item -> 404, existing item that is not the caller's -> 403.
      try {
        const probe = await client.send(new GetCommand({
          TableName: TABLE_NAME,
          Key: { itemId: id },
        }));
        if (!probe.Item) {
          log(event, 'PUT /items/{id}', 'error', { reason: 'item not found', itemId: id });
          return jsonResponse(404, { error: 'item not found' });
        }
      } catch (probeErr) {
        log(event, 'PUT /items/{id}', 'error', { reason: 'GetItem failed', error: probeErr.name });
        return jsonResponse(500, { error: 'failed to update item' });
      }
      log(event, 'PUT /items/{id}', 'error', { reason: 'forbidden', itemId: id });
      return jsonResponse(403, { error: 'forbidden' });
    }
    log(event, 'PUT /items/{id}', 'error', { reason: 'UpdateItem failed', error: err.name });
    return jsonResponse(500, { error: 'failed to update item' });
  }

  log(event, 'PUT /items/{id}', 'success', { itemId: id, done: data.done });
  return jsonResponse(200, toPublicItem(updated));
}

module.exports = { handler };
