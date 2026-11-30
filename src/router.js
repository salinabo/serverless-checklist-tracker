// router — mirrors the API Gateway REST API's routing for local testing.
// Verified live behaviour: unknown routes (e.g. DELETE /items) -> 404.
// In production this dispatch is done by API Gateway itself, not by code;
// the router exists so the 404 behaviour is testable without deploying.
//
// P0 fix (30 Nov 2026): the router also mirrors the Cognito User Pool
// authorizer. A request to a KNOWN route with no verified identity
// (event.requestContext.authorizer.claims.sub missing) is rejected 401
// before any handler runs — the same decision API Gateway makes at the
// gateway, before Lambda is invoked. Unknown routes still return 404:
// API Gateway has no authorizer configured on routes that do not exist.
// Note: the gateway's own 401 body is {"message": "Unauthorized"}; the
// handlers/router use the codebase's {"error": "unauthorized"} shape.
'use strict';

const saveItem = require('./handlers/saveItem');
const listItems = require('./handlers/listItems');
const markDone = require('./handlers/markDone');
const { getCallerSub, jsonResponse } = require('./lib/common');

function routeKey(event) {
  const method = (event.httpMethod || '').toUpperCase();
  const path = event.path || event.resource || '';
  if (method === 'POST' && path === '/items') return 'POST /items';
  if (method === 'GET' && path === '/items') return 'GET /items';
  if (method === 'PUT' && /^\/items\/[^/]+$/.test(path)) return 'PUT /items/{id}';
  return null;
}

async function handler(event) {
  const key = routeKey(event);
  if (!key) {
    // API Gateway's default 404 body for an undefined route.
    return jsonResponse(404, { message: 'Not Found' });
  }
  if (!getCallerSub(event)) {
    return jsonResponse(401, { error: 'unauthorized' });
  }
  switch (key) {
    case 'POST /items': return saveItem.handler(event);
    case 'GET /items': return listItems.handler(event);
    case 'PUT /items/{id}': return markDone.handler(event);
    default:
      return jsonResponse(404, { message: 'Not Found' });
  }
}

module.exports = { handler, routeKey };
