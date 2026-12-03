'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  createReturnsTable,
  createReturn,
  advanceReturn,
  getReturn,
  calculateRefund,
} = require('../src/workflow');
const { createServer } = require('../src/server');

const PURCHASE = '2026-01-01T00:00:00.000Z';
// Day 10 after purchase: Jan 11. Day 45 after purchase: Feb 15.
const DAY_10 = '2026-01-11T00:00:00.000Z';
const DAY_45 = '2026-02-15T00:00:00.000Z';

function newReturn(table, overrides = {}) {
  return createReturn(table, {
    customerId: 'cust_1',
    orderId: 'ord_1',
    item: { sku: 'SHOE-001', priceCents: 10000, purchaseDate: PURCHASE },
    requestDate: DAY_10,
    ...overrides,
  });
}

function walkToInspected(table, id, { tokenPrefix, condition = 'good', extra = {} }) {
  advanceReturn(table, id, { toState: 'LabelIssued', token: `${tokenPrefix}-1` });
  advanceReturn(table, id, { toState: 'InTransit', token: `${tokenPrefix}-2` });
  advanceReturn(table, id, { toState: 'Received', token: `${tokenPrefix}-3` });
  return advanceReturn(table, id, { toState: 'Inspected', token: `${tokenPrefix}-4`, condition, ...extra });
}

test('happy path to Refunded with full refund inside 30 days', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  walkToInspected(table, created.returnId, { tokenPrefix: 'happy' });
  const { record } = advanceReturn(table, created.returnId, { toState: 'Refunded', token: 'happy-5' });
  assert.equal(record.state, 'Refunded');
  assert.equal(record.refund.refundCents, 10000);
  assert.equal(record.refund.restockingFeeCents, 0);
  assert.equal(record.refund.rule, 'full_within_30_days');
});

test('damaged item is rejected with a reason code and no refund', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  walkToInspected(table, created.returnId, {
    tokenPrefix: 'dmg',
    condition: 'damaged',
    extra: { damageReason: 'cracked sole', damageCode: 'DAMAGED_ITEM' },
  });
  // A damaged item cannot be refunded...
  assert.throws(
    () => advanceReturn(table, created.returnId, { toState: 'Refunded', token: 'dmg-5a' }),
    (err) => err.code === 'INVALID_TRANSITION',
  );
  // ...only rejected.
  const { record } = advanceReturn(table, created.returnId, { toState: 'Rejected', token: 'dmg-5' });
  assert.equal(record.state, 'Rejected');
  assert.equal(record.rejection.reasonCode, 'DAMAGED_ITEM');
  assert.equal(record.rejection.detail, 'cracked sole');
  assert.equal(record.refund.refundCents, 0);
});

test('refund math: day 10 is full, day 45 loses the 15% restocking fee', () => {
  const day10 = calculateRefund({ priceCents: 10000, purchaseDate: PURCHASE, requestDate: DAY_10, condition: 'good' });
  assert.equal(day10.daysSincePurchase, 10);
  assert.equal(day10.refundCents, 10000);
  assert.equal(day10.restockingFeeCents, 0);

  const day45 = calculateRefund({ priceCents: 10000, purchaseDate: PURCHASE, requestDate: DAY_45, condition: 'good' });
  assert.equal(day45.daysSincePurchase, 45);
  assert.equal(day45.restockingFeeCents, 1500);
  assert.equal(day45.refundCents, 8500);
  assert.equal(day45.rule, 'minus_restocking_after_30_days');
});

test('invalid transition is blocked and state is unchanged', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  assert.throws(
    () => advanceReturn(table, created.returnId, { toState: 'Received', token: 'bad-1' }),
    (err) => err.code === 'INVALID_TRANSITION',
  );
  assert.throws(
    () => advanceReturn(table, created.returnId, { toState: 'Refunded', token: 'bad-2' }),
    (err) => err.code === 'INVALID_TRANSITION',
  );
  const after = getReturn(table, created.returnId);
  assert.equal(after.state, 'Requested');
  assert.equal(after.history.length, 1);
  assert.deepEqual(after.processedTokens, []);
});

test('duplicate advance token is a no-op (idempotent)', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  const first = advanceReturn(table, created.returnId, { toState: 'LabelIssued', token: 'dup-1' });
  assert.equal(first.idempotentReplay, false);
  const historyLength = first.record.history.length;

  const second = advanceReturn(table, created.returnId, { toState: 'LabelIssued', token: 'dup-1' });
  assert.equal(second.idempotentReplay, true);
  assert.equal(second.record.state, 'LabelIssued');
  assert.equal(second.record.history.length, historyLength);
});

test('state history is complete and in order on the happy path', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  walkToInspected(table, created.returnId, { tokenPrefix: 'hist' });
  advanceReturn(table, created.returnId, { toState: 'Refunded', token: 'hist-5' });

  const record = getReturn(table, created.returnId);
  assert.deepEqual(
    record.history.map((h) => h.state),
    ['Requested', 'LabelIssued', 'InTransit', 'Received', 'Inspected', 'Refunded'],
  );
  for (const entry of record.history) {
    assert.ok(entry.at, 'every history entry has a timestamp');
    assert.ok(entry.note, 'every history entry has a note');
  }
  assert.deepEqual(record.history.slice(1).map((h) => h.token), ['hist-1', 'hist-2', 'hist-3', 'hist-4', 'hist-5']);
});

test('inspection retry: a transient failure is retried and then succeeds', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  const { record, caught } = walkToInspected(table, created.returnId, {
    tokenPrefix: 'retry',
    extra: { inspectionFailuresBeforeSuccess: 1 },
  });
  assert.equal(caught, undefined);
  assert.equal(record.state, 'Inspected');
  assert.equal(record.inspection.attempts, 2);
  assert.equal(record.inspection.condition, 'good');
});

test('inspection catch: failures beyond MaxAttempts route to Rejected', () => {
  const table = createReturnsTable();
  const created = newReturn(table);
  advanceReturn(table, created.returnId, { toState: 'LabelIssued', token: 'catch-1' });
  advanceReturn(table, created.returnId, { toState: 'InTransit', token: 'catch-2' });
  advanceReturn(table, created.returnId, { toState: 'Received', token: 'catch-3' });
  const { record, caught } = advanceReturn(table, created.returnId, {
    toState: 'Inspected',
    token: 'catch-4',
    inspectionFailuresBeforeSuccess: 99,
  });
  assert.equal(caught, true);
  assert.equal(record.state, 'Rejected');
  assert.equal(record.rejection.reasonCode, 'INSPECTION_FAILED');
  assert.equal(record.refund.refundCents, 0);
});

test('good item can be Exchanged instead of refunded', () => {
  const table = createReturnsTable();
  const created = newReturn(table, { requestedOutcome: 'exchange' });
  walkToInspected(table, created.returnId, { tokenPrefix: 'exch' });
  const { record } = advanceReturn(table, created.returnId, { toState: 'Exchanged', token: 'exch-5' });
  assert.equal(record.state, 'Exchanged');
  assert.equal(record.refund.refundCents, 0);
});

test('REST API: create, advance, and fetch with history over HTTP', async () => {
  const server = createServer(createReturnsTable());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const post = (path, body) =>
      fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const createRes = await post('/returns', {
      customerId: 'cust_http',
      orderId: 'ord_http',
      item: { sku: 'SHOE-002', priceCents: 5000, purchaseDate: PURCHASE },
      requestDate: DAY_10,
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.state, 'Requested');

    const advRes = await post(`/returns/${created.returnId}/advance`, { toState: 'LabelIssued', token: 'http-1' });
    assert.equal(advRes.status, 200);

    const badRes = await post(`/returns/${created.returnId}/advance`, { toState: 'Refunded', token: 'http-2' });
    assert.equal(badRes.status, 409);

    const getRes = await fetch(`${base}/returns/${created.returnId}`);
    assert.equal(getRes.status, 200);
    const fetched = await getRes.json();
    assert.equal(fetched.state, 'LabelIssued');
    assert.deepEqual(fetched.history.map((h) => h.state), ['Requested', 'LabelIssued']);

    const missingRes = await fetch(`${base}/returns/does-not-exist`);
    assert.equal(missingRes.status, 404);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
