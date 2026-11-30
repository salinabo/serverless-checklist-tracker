// Auth + membership tests — the BEFORE/AFTER proof for the P0 fix.
// BEFORE (live API, verified 16 Nov + 30 Nov 2026): no authentication at
// all — anyone could POST/GET/PUT any item; one shared global list.
// AFTER: a Cognito authorizer rejects anonymous requests (401) at the
// gateway, and the handlers enforce checklist membership on top of it:
// every item carries ownerId (the creator's Cognito sub) + checklistId,
// listItems Queries the ChecklistIndex GSI instead of scanning, and
// markDone is a single conditional UpdateItem (existence + ownership).
// DynamoDB is mocked (test/mockClient.js); no AWS credentials or network.
// Adversarial cases: anonymous callers, cross-user access, forged
// checklistIds, injection-style checklistIds treated as opaque strings,
// tampered/missing sub claims, and pre-migration legacy rows.
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MockDocClient } = require('./mockClient');
const common = require('../src/lib/common');
const saveItem = require('../src/handlers/saveItem');
const listItems = require('../src/handlers/listItems');
const markDone = require('../src/handlers/markDone');
const router = require('../src/router');

// Two users. subs are the Cognito `sub` claim values; each user's personal
// checklist id is their own sub when no checklistId is supplied.
const A = 'user-a';
const B = 'user-b';

function item(itemId, ownerId, checklistId, title, done, createdAt) {
  return { itemId, ownerId, checklistId, title, done, createdAt, updatedAt: createdAt };
}

function seedAB() {
  return [
    item('a-1', A, 'checklist-a', 'A item one', false, 1000),
    item('a-2', A, 'checklist-a', 'A item two', true, 2000),
    item('b-1', B, 'checklist-b', 'B item one', false, 1500),
  ];
}

function event(method, path, body, pathParameters, options) {
  const opts = options || {};
  const requestContext = { requestId: 'test-correlation-id' };
  if (opts.claims !== undefined) {
    // Explicit claims object (lets tests pass {} / tampered values).
    requestContext.authorizer = { claims: opts.claims };
  } else if (!opts.anonymous) {
    requestContext.authorizer = { claims: { sub: opts.sub || A } };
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

// ------------------------------------------------------- anonymous -> 401

test('BEFORE/AFTER: anonymous POST /items via router returns 401', async () => {
  common.setDocClient(new MockDocClient());
  const res = await router.handler(event('POST', '/items', { title: 'x' }, null, { anonymous: true }));
  assert.equal(res.statusCode, 401);
  assert.deepEqual(parse(res), { error: 'unauthorized' });
});

test('BEFORE/AFTER: anonymous GET /items via router returns 401', async () => {
  common.setDocClient(new MockDocClient(seedAB()));
  const res = await router.handler(event('GET', '/items', undefined, null, { anonymous: true }));
  assert.equal(res.statusCode, 401);
});

test('BEFORE/AFTER: anonymous PUT /items/{id} via router returns 401', async () => {
  common.setDocClient(new MockDocClient(seedAB()));
  const res = await router.handler(
    event('PUT', '/items/b-1', { done: true }, { id: 'b-1' }, { anonymous: true }));
  assert.equal(res.statusCode, 401);
});

test('BEFORE/AFTER: anonymous direct handler calls return 401 (defence in depth)', async () => {
  common.setDocClient(new MockDocClient(seedAB()));
  const anon = { anonymous: true };
  assert.equal((await saveItem.handler(event('POST', '/items', { title: 'x' }, null, anon))).statusCode, 401);
  assert.equal((await listItems.handler(event('GET', '/items', undefined, null, anon))).statusCode, 401);
  assert.equal((await markDone.handler(event('PUT', '/items/b-1', { done: true }, { id: 'b-1' }, anon))).statusCode, 401);
});

test('anonymous request to an unknown route still returns 404, not 401', async () => {
  common.setDocClient(new MockDocClient());
  const res = await router.handler(event('DELETE', '/items', undefined, null, { anonymous: true }));
  assert.equal(res.statusCode, 404);
});

// ------------------------------------------- tampered / missing sub -> 401

test('ADVERSARIAL: authorizer claims with no sub returns 401', async () => {
  common.setDocClient(new MockDocClient());
  const res = await saveItem.handler(
    event('POST', '/items', { title: 'x' }, null, { claims: {} }));
  assert.equal(res.statusCode, 401);
});

test('ADVERSARIAL: tampered sub claim (empty string, non-string) returns 401', async () => {
  common.setDocClient(new MockDocClient());
  const empty = await saveItem.handler(
    event('POST', '/items', { title: 'x' }, null, { claims: { sub: '' } }));
  assert.equal(empty.statusCode, 401);
  const numeric = await listItems.handler(
    event('GET', '/items', undefined, null, { claims: { sub: 12345 } }));
  assert.equal(numeric.statusCode, 401);
});

// --------------------------------------------------- cross-user -> 403

test('user A reading user B\'s checklist returns 403 and leaks nothing', async () => {
  common.setDocClient(new MockDocClient(seedAB()));
  const res = await listItems.handler(event('GET', '/items', undefined, null,
    { sub: A, queryStringParameters: { checklistId: 'checklist-b' } }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'forbidden' });
});

test('user A marking user B\'s item done returns 403 and the item is unchanged', async () => {
  const client = new MockDocClient(seedAB());
  common.setDocClient(client);
  const res = await markDone.handler(
    event('PUT', '/items/b-1', { done: true }, { id: 'b-1' }, { sub: A }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'forbidden' });
  assert.equal(client.store.get('b-1').done, false);
});

test('user A PUTting their own item with a forged checklistId returns 403, item unchanged', async () => {
  const client = new MockDocClient(seedAB());
  common.setDocClient(client);
  const res = await markDone.handler(event('PUT', '/items/a-1',
    { done: true, checklistId: 'checklist-b' }, { id: 'a-1' }, { sub: A }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'forbidden' });
  assert.equal(client.store.get('a-1').done, false);
  // And the plain PUT of the same own item (no checklistId) still works.
  const plain = await markDone.handler(
    event('PUT', '/items/a-1', { done: true }, { id: 'a-1' }, { sub: A }));
  assert.equal(plain.statusCode, 200);
  assert.equal(parse(plain).done, true);
});

test('cross-checklist with a valid token: A PUTs B\'s item claiming A\'s own checklist returns 403', async () => {
  const client = new MockDocClient(seedAB());
  common.setDocClient(client);
  const res = await markDone.handler(event('PUT', '/items/b-1',
    { done: true, checklistId: 'checklist-a' }, { id: 'b-1' }, { sub: A }));
  assert.equal(res.statusCode, 403);
  assert.equal(client.store.get('b-1').done, false);
});

test('user A creating an item in user B\'s checklist returns 403 and creates nothing', async () => {
  const client = new MockDocClient(seedAB());
  common.setDocClient(client);
  const res = await saveItem.handler(event('POST', '/items',
    { title: 'sneaky', checklistId: 'checklist-b' }, null, { sub: A }));
  assert.equal(res.statusCode, 403);
  assert.deepEqual(parse(res), { error: 'forbidden' });
  assert.equal(client.store.size, 3);
});

test('PUT for a missing id returns 404, not 403 (existence is distinguished)', async () => {
  common.setDocClient(new MockDocClient(seedAB()));
  const res = await markDone.handler(
    event('PUT', '/items/nope', { done: true }, { id: 'nope' }, { sub: A }));
  assert.equal(res.statusCode, 404);
  assert.deepEqual(parse(res), { error: 'item not found' });
});

// ------------------------------------------- injection-style checklistIds

test('ADVERSARIAL: injection-style checklistId in GET is an opaque string — no cross-access', async () => {
  common.setDocClient(new MockDocClient(seedAB()));
  const res = await listItems.handler(event('GET', '/items', undefined, null,
    { sub: A, queryStringParameters: { checklistId: "checklist-b' OR '1'='1" } }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res), { items: [] }); // matches no checklist; B's item not leaked
});

test('ADVERSARIAL: injection-style checklistId in PUT body returns 403, item unchanged', async () => {
  const client = new MockDocClient(seedAB());
  common.setDocClient(client);
  const res = await markDone.handler(event('PUT', '/items/b-1',
    { done: true, checklistId: "checklist-b' OR '1'='1" }, { id: 'b-1' }, { sub: A }));
  assert.equal(res.statusCode, 403);
  assert.equal(client.store.get('b-1').done, false);
});

test('ADVERSARIAL: injection-style checklistId in POST is stored verbatim as its own checklist', async () => {
  const client = new MockDocClient(seedAB());
  common.setDocClient(client);
  const weird = 'checklist-b"; DROP TABLE ChecklistItems; --';
  const res = await saveItem.handler(event('POST', '/items',
    { title: 'weird name', checklistId: weird }, null, { sub: A }));
  assert.equal(res.statusCode, 201);
  // The weird id is A's own new checklist, not B's: B's item is untouched
  // and A still cannot read B's checklist.
  assert.equal(client.store.get('b-1').ownerId, B);
  const listB = await listItems.handler(event('GET', '/items', undefined, null,
    { sub: A, queryStringParameters: { checklistId: 'checklist-b' } }));
  assert.equal(listB.statusCode, 403);
  const listWeird = await listItems.handler(event('GET', '/items', undefined, null,
    { sub: A, queryStringParameters: { checklistId: weird } }));
  assert.equal(listWeird.statusCode, 200);
  assert.equal(parse(listWeird).items.length, 1);
});

// ------------------------------------------------- legacy rows: deny by default

test('ADVERSARIAL: pre-migration legacy item (no ownerId/checklistId) cannot be modified — 403', async () => {
  const client = new MockDocClient([
    { itemId: 'legacy-1', title: 'old public item', done: false, createdAt: 100, updatedAt: 100 },
  ]);
  common.setDocClient(client);
  const res = await markDone.handler(
    event('PUT', '/items/legacy-1', { done: true }, { id: 'legacy-1' }, { sub: A }));
  assert.equal(res.statusCode, 403); // exists, but no owner -> deny, not 404
  assert.equal(client.store.get('legacy-1').done, false);
});

test('ADVERSARIAL: pre-migration legacy item never appears in any user\'s list', async () => {
  common.setDocClient(new MockDocClient([
    { itemId: 'legacy-1', title: 'old public item', done: false, createdAt: 100, updatedAt: 100 },
    item('a-1', A, 'user-a', 'A item', false, 200),
  ]));
  const res = await listItems.handler(event('GET', '/items', undefined, null, { sub: A }));
  assert.equal(res.statusCode, 200);
  assert.deepEqual(parse(res).items.map((i) => i.id), ['a-1']);
});

// ------------------------------------------------- happy path still works

test('POST without checklistId stamps ownerId + personal checklist (sub), public shape unchanged', async () => {
  const client = new MockDocClient();
  common.setDocClient(client);
  const res = await saveItem.handler(event('POST', '/items', { title: 'my item' }, null, { sub: A }));
  assert.equal(res.statusCode, 201);
  assert.deepEqual(Object.keys(parse(res)).sort(), ['created_at', 'done', 'id', 'title']);
  const stored = [...client.store.values()][0];
  assert.equal(stored.ownerId, A);
  assert.equal(stored.checklistId, A);
});

test('full authenticated flow: A creates in checklist-a, lists it, marks done; B sees none of it', async () => {
  const client = new MockDocClient();
  common.setDocClient(client);
  const created = await saveItem.handler(event('POST', '/items',
    { title: 'flow item', checklistId: 'checklist-a' }, null, { sub: A }));
  assert.equal(created.statusCode, 201);
  const id = parse(created).id;

  const listed = await listItems.handler(event('GET', '/items', undefined, null,
    { sub: A, queryStringParameters: { checklistId: 'checklist-a' } }));
  assert.equal(listed.statusCode, 200);
  assert.deepEqual(parse(listed).items.map((i) => i.id), [id]);

  const marked = await markDone.handler(
    event('PUT', `/items/${id}`, { done: true }, { id }, { sub: A }));
  assert.equal(marked.statusCode, 200);
  assert.equal(parse(marked).done, true);

  const bList = await listItems.handler(event('GET', '/items', undefined, null,
    { sub: B, queryStringParameters: { checklistId: 'checklist-a' } }));
  assert.equal(bList.statusCode, 403);
  const bPut = await markDone.handler(
    event('PUT', `/items/${id}`, { done: false }, { id }, { sub: B }));
  assert.equal(bPut.statusCode, 403);
  assert.equal(client.store.get(id).done, true);
});
