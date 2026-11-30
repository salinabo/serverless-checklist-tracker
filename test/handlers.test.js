// Handler unit tests — prove the exact verified live behaviours:
//   201 on valid POST, 400 on empty title, GET newest-first (and [] when empty),
//   PUT done toggle, 404 for unknown route, plus validation edge cases.
// DynamoDB is mocked (test/mockClient.js); no AWS credentials or network needed.
// P0 fix (30 Nov 2026): every test runs as an AUTHENTICATED caller — the
// event helper carries authorizer claims (sub 'user-a') by default, and
// seeds carry ownerId/checklistId. Anonymous/adversarial cases live in
// test/auth.test.js.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MockDocClient } = require('./mockClient');
const common = require('../src/lib/common');
const saveItem = require('../src/handlers/saveItem');
const listItems = require('../src/handlers/listItems');
const markDone = require('../src/handlers/markDone');
const router = require('../src/router');

function event(method, path, body, pathParameters, options) {
  const opts = options || {};
  const requestContext = { requestId: 'test-correlation-id' };
  if (!opts.anonymous) {
    // Authenticated by default: the Cognito authorizer verified this caller.
    requestContext.authorizer = { claims: { sub: opts.sub || 'user-a' } };
  }
  return {
    httpMethod: method,
    path,
    resource: path,
    body: body === undefined ? null : JSON.stringify(body),
    pathParameters: pathParameters || null,
    queryStringParameters: opts.queryStringParameters || null,
    requestContext,
  };
}

function parse(res) {
  return JSON.parse(res.body);
}

test('POST /items with a valid title returns 201 with id, done=false, created_at', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', {
    title: 'Give this Lambda a least-privilege IAM role',
  }));
  assert.equal(res.statusCode, 201);
  const body = parse(res);
  assert.equal(body.title, 'Give this Lambda a least-privilege IAM role');
  assert.equal(body.done, false);
  assert.match(body.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(typeof body.created_at, 'number');
  assert.ok(body.created_at > 0);
  // Exact public shape: no internal fields leak.
  assert.deepEqual(Object.keys(body).sort(), ['created_at', 'done', 'id', 'title']);
});

test('POST /items with an empty title returns 400 {"error": "title is required"}', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', { title: '' }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'title is required' });
});

test('POST /items with a missing title returns 400 title is required', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', {}));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'title is required' });
});

test('POST /items with a whitespace-only title returns 400 title is required', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', { title: '   ' }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'title is required' });
});

test('POST /items with a title of 200+ chars returns 400', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', { title: 'x'.repeat(200) }));
  assert.equal(res.statusCode, 400);
  assert.equal(parse(res).error, 'title must be under 200 characters');
});

test('POST /items with a 199-char title succeeds (under-200 boundary)', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', { title: 'x'.repeat(199) }));
  assert.equal(res.statusCode, 201);
});

test('POST /items with no JSON body returns 400', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(event('POST', '/items', undefined));
  assert.equal(res.statusCode, 400);
});

test('GET /items returns items newest first', async () => {
  const seed = [
    { itemId: 'a', ownerId: 'user-a', checklistId: 'user-a', title: 'old', done: false, createdAt: 1000, updatedAt: 1000 },
    { itemId: 'b', ownerId: 'user-a', checklistId: 'user-a', title: 'new', done: true, createdAt: 3000, updatedAt: 3000 },
    { itemId: 'c', ownerId: 'user-a', checklistId: 'user-a', title: 'mid', done: false, createdAt: 2000, updatedAt: 2000 },
  ];
  common.setDocClient(new MockDocClient(seed));
  const res = await listItems.handler(event('GET', '/items'));
  assert.equal(res.statusCode, 200);
  const body = parse(res);
  assert.deepEqual(body.items.map((i) => i.id), ['b', 'c', 'a']);
  assert.deepEqual(body.items[0], { id: 'b', title: 'new', done: true, created_at: 3000 });
});

test('GET /items on an empty table returns {"items": []}', async () => {
  common.setDocClient(new MockDocClient());
  const res = await listItems.handler(event('GET', '/items'));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), { items: [] });
});

test('PUT /items/{id} {"done": true} returns 200 with done=true', async () => {
  const seed = [
    { itemId: 'id-1', ownerId: 'user-a', checklistId: 'user-a', title: 'Give this Lambda a least-privilege IAM role', done: false, createdAt: 1794782089, updatedAt: 1794782089 },
  ];
  common.setDocClient(new MockDocClient(seed));
  const res = await markDone.handler(event('PUT', '/items/id-1', { done: true }, { id: 'id-1' }));
  assert.equal(res.statusCode, 200);
  const body = parse(res);
  assert.equal(body.done, true);
  assert.equal(body.id, 'id-1');
  assert.equal(body.title, 'Give this Lambda a least-privilege IAM role');
  assert.equal(body.created_at, 1794782089);
});

test('PUT /items/{id} can toggle done back to false', async () => {
  const seed = [
    { itemId: 'id-1', ownerId: 'user-a', checklistId: 'user-a', title: 'x', done: true, createdAt: 100, updatedAt: 100 },
  ];
  common.setDocClient(new MockDocClient(seed));
  const res = await markDone.handler(event('PUT', '/items/id-1', { done: false }, { id: 'id-1' }));
  assert.equal(res.statusCode, 200);
  assert.equal(parse(res).done, false);
});

test('PUT /items/{id} for an unknown id returns 404 item not found', async () => {
  common.setDocClient(new MockDocClient());
  const res = await markDone.handler(event('PUT', '/items/nope', { done: true }, { id: 'nope' }));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(parse(res), { error: 'item not found' });
});

test('PUT /items/{id} with a non-boolean done returns 400', async () => {
  const seed = [{ itemId: 'id-1', ownerId: 'user-a', checklistId: 'user-a', title: 'x', done: false, createdAt: 100, updatedAt: 100 }];
  common.setDocClient(new MockDocClient(seed));
  const res = await markDone.handler(event('PUT', '/items/id-1', { done: 'yes' }, { id: 'id-1' }));
  assert.equal(res.statusCode, 400);
  assert.deepEqual(parse(res), { error: 'done must be a boolean' });
});

test('router: DELETE /items returns 404 (unknown route)', async () => {
  common.setDocClient(new MockDocClient());
  const res = await router.handler(event('DELETE', '/items'));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(parse(res), { message: 'Not Found' });
});

test('router: GET /nope returns 404', async () => {
  common.setDocClient(new MockDocClient());
  const res = await router.handler(event('GET', '/nope'));
  assert.equal(res.statusCode, 404);
});

test('router: POST /items end-to-end through the router returns 201', async () => {
  common.setDocClient(new MockDocClient());
  const res = await router.handler(event('POST', '/items', { title: 'router check' }));
  assert.equal(res.statusCode, 201);
  assert.equal(parse(res).done, false);
});
