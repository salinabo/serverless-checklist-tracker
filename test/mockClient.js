// In-memory mock of the DynamoDB DocumentClient used by the handler tests.
// Implements send() for the commands the handlers use, backed by a Map.
//   - QueryCommand simulates the ChecklistIndex GSI: it filters stored rows
//     by checklistId equality. The value is compared as an opaque string,
//     exactly like a DynamoDB key condition — operator/keyword-looking
//     content cannot match a different checklist.
//   - UpdateCommand evaluates the ConditionExpression the handlers build
//     (attribute_exists(itemId) AND ownerId = :ownerId, optionally AND
//     checklistId = :checklistId) and throws an error named
//     ConditionalCheckFailedException when it fails, like real DynamoDB.
//     Other commands are not condition-evaluated; only the shapes the
//     handlers actually send are supported.
//   - ScanCommand is kept for completeness (no handler uses it any more).
//     GSI reads are eventually consistent in real DynamoDB; this mock is
//     strongly consistent, so it cannot catch consistency-timing bugs.
'use strict';

class MockDocClient {
  constructor(seed) {
    this.store = new Map();
    for (const item of seed || []) this.store.set(item.itemId, { ...item });
  }

  async send(command) {
    const name = command.constructor.name;
    const input = command.input;
    if (name === 'PutCommand') {
      this.store.set(input.Item.itemId, { ...input.Item });
      return {};
    }
    if (name === 'ScanCommand') {
      return { Items: [...this.store.values()] };
    }
    if (name === 'QueryCommand') {
      // GSI key condition: checklistId = :checklistId (opaque equality).
      const wanted = input.ExpressionAttributeValues[':checklistId'];
      const items = [...this.store.values()].filter((row) => row.checklistId === wanted);
      return { Items: items };
    }
    if (name === 'GetCommand') {
      return { Item: this.store.get(input.Key.itemId) };
    }
    if (name === 'UpdateCommand') {
      const row = this.store.get(input.Key.itemId);
      if (!this._conditionHolds(input, row)) {
        const err = new Error('The conditional request failed');
        err.name = 'ConditionalCheckFailedException';
        throw err;
      }
      const updated = {
        ...row,
        done: input.ExpressionAttributeValues[':done'],
        updatedAt: input.ExpressionAttributeValues[':updatedAt'],
      };
      this.store.set(input.Key.itemId, updated);
      return { Attributes: updated };
    }
    throw new Error(`MockDocClient: unsupported command ${name}`);
  }

  // Evaluates the exact ConditionExpression shapes markDone builds.
  // Returns false when the condition fails (missing item, wrong owner,
  // or wrong checklist). Anything unrecognised fails closed (false).
  _conditionHolds(input, row) {
    const condition = input.ConditionExpression || '';
    const values = input.ExpressionAttributeValues || {};
    if (!condition.includes('attribute_exists(itemId)')) return false;
    if (!row) return false;
    if (condition.includes('ownerId = :ownerId') && row.ownerId !== values[':ownerId']) return false;
    if (condition.includes('checklistId = :checklistId') && row.checklistId !== values[':checklistId']) return false;
    return true;
  }
}

module.exports = { MockDocClient };
