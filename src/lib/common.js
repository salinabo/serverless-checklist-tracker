// Shared helpers for the Checklist Tracker Lambdas.
// Matches the deployed app's verified behaviour (probed 16 Nov + 30 Nov 2026).
'use strict';

const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');

const TABLE_NAME = process.env.TABLE_NAME || 'ChecklistItems';

let docClient = null;

/** Test seam: inject a mock document client. Production uses the real one. */
function setDocClient(client) {
  docClient = client;
}

function getDocClient() {
  if (!docClient) {
    docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }
  return docClient;
}

/** Public API shape. The live API returns snake_case `created_at` and a
 *  boolean `done` — NOT the draft doc's `status` / `createdAt` names.
 *  Stored rows keep `itemId`, `createdAt`/`updatedAt` (epoch seconds). */
function toPublicItem(row) {
  return {
    id: row.itemId,
    title: row.title,
    done: Boolean(row.done),
    created_at: row.createdAt,
  };
}

/** Epoch-seconds timestamp, matching the live API (e.g. 1794782089). */
function nowEpochSeconds() {
  return Math.floor(Date.now() / 1000);
}

function correlationId(event) {
  return (event && event.requestContext && event.requestContext.requestId) || 'local';
}

/** Structured JSON log line, as the deployed Lambdas emit to CloudWatch. */
function log(event, route, outcome, extra) {
  console.log(JSON.stringify({
    level: outcome === 'error' ? 'error' : 'info',
    correlationId: correlationId(event),
    route,
    outcome,
    ...extra,
  }));
}

function jsonResponse(statusCode, body) {
  return {
    statusCode,
    headers: {
      'Content-Type': 'application/json',
      // The deployed API allows any origin (see KNOWN-WEAKNESSES.md).
      'Access-Control-Allow-Origin': '*',
    },
    body: JSON.stringify(body),
  };
}

/**
 * Validate a checklist title. Mirrors the API Gateway request validation
 * (title: required, non-empty string, under 200 characters) so the Lambda
 * also rejects bad input if invoked directly.
 * Returns an error string, or null when valid.
 */
function validateTitle(title) {
  if (typeof title !== 'string' || title.trim().length === 0) {
    return 'title is required';
  }
  if (title.length >= 200) {
    return 'title must be under 200 characters';
  }
  return null;
}

/** Parse a JSON request body. Returns { data } or { error }. */
function parseJsonBody(event) {
  if (!event || !event.body) {
    return { error: 'JSON body is required' };
  }
  try {
    return { data: JSON.parse(event.body) };
  } catch (_e) {
    return { error: 'body must be valid JSON' };
  }
}

/**
 * Caller identity from a Cognito User Pool authorizer.
 * API Gateway puts the verified ID-token claims at
 * event.requestContext.authorizer.claims; `sub` is the stable Cognito user id.
 * Returns the sub string, or null when there is no verified identity
 * (anonymous request, missing/tampered claims). Handlers deny by default:
 * a null sub is never treated as "some user".
 */
function getCallerSub(event) {
  const claims = event
    && event.requestContext
    && event.requestContext.authorizer
    && event.requestContext.authorizer.claims;
  const sub = claims && claims.sub;
  return (typeof sub === 'string' && sub.length > 0) ? sub : null;
}

/**
 * Validate a checklist id. Checklist ids are opaque strings: they are only
 * ever passed to DynamoDB as expression attribute VALUES, never interpolated
 * into an expression, so operator/keyword-looking content (e.g. "' OR '1'='1")
 * cannot change the query — it simply matches no checklist. Only type and
 * length are enforced here.
 * Returns an error string, or null when valid.
 */
function validateChecklistId(checklistId) {
  if (typeof checklistId !== 'string' || checklistId.trim().length === 0) {
    return 'checklistId is required';
  }
  if (checklistId.length > 128) {
    return 'checklistId must be under 128 characters';
  }
  return null;
}

/**
 * Resolve the checklist a request targets. The caller may name one
 * explicitly (POST body, GET query string, PUT query string or body);
 * when none is given the caller's personal checklist is used, whose id is
 * their own Cognito sub. Returns { checklistId } or { error }.
 */
function resolveChecklistId(event, body, sub) {
  const fromQuery = event
    && event.queryStringParameters
    && event.queryStringParameters.checklistId;
  const fromBody = body && body.checklistId;
  const checklistId = fromQuery || fromBody || sub;
  const error = validateChecklistId(checklistId);
  if (error) return { error };
  return { checklistId };
}

module.exports = {
  TABLE_NAME,
  setDocClient,
  getDocClient,
  toPublicItem,
  nowEpochSeconds,
  correlationId,
  log,
  jsonResponse,
  validateTitle,
  parseJsonBody,
  getCallerSub,
  validateChecklistId,
  resolveChecklistId,
};
