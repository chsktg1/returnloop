'use strict';
// ReturnLoop workflow core
// Plain Node, stdlib only. Emulates, locally:
//   - AWS Step Functions: an explicit state definition with Retry / Catch on
//     the inspection task (see STEP_FUNCTION_DEFINITION below).
//   - AWS DynamoDB: an in-memory table with a partition key and get/put/query.
//   - AWS Lambda: each transition handler below is a pure function of
//     (record, payload) -> new record, the way a Lambda task handler is.

const { randomUUID } = require('node:crypto');

// ---------------------------------------------------------------------------
// Step-function style state definition
// ---------------------------------------------------------------------------

const STATES = Object.freeze([
  'Requested',
  'LabelIssued',
  'InTransit',
  'Received',
  'Inspected',
  'Refunded',
  'Rejected',
  'Exchanged',
]);

const TERMINAL_STATES = Object.freeze(['Refunded', 'Rejected', 'Exchanged']);

const ALLOWED_TRANSITIONS = Object.freeze({
  Requested: Object.freeze(['LabelIssued']),
  LabelIssued: Object.freeze(['InTransit']),
  InTransit: Object.freeze(['Received']),
  Received: Object.freeze(['Inspected']),
  // Narrowed further at runtime by the inspection outcome:
  //   condition "good"    -> Refunded | Exchanged
  //   condition "damaged" -> Rejected only
  Inspected: Object.freeze(['Refunded', 'Rejected', 'Exchanged']),
  Refunded: Object.freeze([]),
  Rejected: Object.freeze([]),
  Exchanged: Object.freeze([]),
});

// Mirrors the shape of an Amazon States Language definition for this flow.
// The engine in this file actually enforces the Retry / Catch written here
// for the InspectItem task.
const STEP_FUNCTION_DEFINITION = Object.freeze({
  Comment: 'ReturnLoop retail returns workflow (local emulation)',
  StartAt: 'Requested',
  States: {
    Requested: { Type: 'Task', Resource: 'issueLabel', Next: 'LabelIssued' },
    LabelIssued: { Type: 'Pass', Next: 'InTransit' },
    InTransit: { Type: 'Pass', Next: 'Received' },
    Received: { Type: 'Pass', Next: 'Inspected' },
    Inspected: {
      Type: 'Task',
      Resource: 'inspectItem',
      Retry: [
        {
          ErrorEquals: ['TransientInspectionError'],
          IntervalSeconds: 0, // local emulation: no real backoff wait
          MaxAttempts: 3,
          BackoffRate: 2.0,
        },
      ],
      Catch: [
        {
          ErrorEquals: ['States.ALL'],
          Next: 'Rejected',
          ResultPath: '$.inspectionError',
        },
      ],
      Next: 'DecideOutcome',
    },
    DecideOutcome: {
      Type: 'Choice',
      Choices: [
        { Variable: '$.inspection.condition', StringEquals: 'damaged', Next: 'Rejected' },
        { Variable: '$.requestedOutcome', StringEquals: 'exchange', Next: 'Exchanged' },
      ],
      Default: 'Refunded',
    },
    Refunded: { Type: 'Task', Resource: 'issueRefund', End: true },
    Rejected: { Type: 'Task', Resource: 'recordRejection', End: true },
    Exchanged: { Type: 'Task', Resource: 'shipExchange', End: true },
  },
});

const INSPECTION_MAX_ATTEMPTS = 3;
const RESTOCKING_FEE_RATE = 0.15; // 15% after the free-return window
const FREE_RETURN_WINDOW_DAYS = 30;

const REASON_CODES = Object.freeze({
  DAMAGED_ITEM: 'DAMAGED_ITEM',
  INSPECTION_FAILED: 'INSPECTION_FAILED',
  CUSTOMER_REQUEST: 'CUSTOMER_REQUEST',
});

// ---------------------------------------------------------------------------
// In-memory DynamoDB-style table
// ---------------------------------------------------------------------------

class InMemoryTable {
  constructor({ name, partitionKey }) {
    if (!name || !partitionKey) throw new Error('table name and partitionKey are required');
    this.name = name;
    this.partitionKey = partitionKey;
    this.items = new Map(); // partitionKeyValue -> item
  }

  put(item) {
    const key = item[this.partitionKey];
    if (key === undefined || key === null || key === '') {
      throw new Error(`missing partition key "${this.partitionKey}"`);
    }
    this.items.set(String(key), structuredClone(item));
    return structuredClone(item);
  }

  get(partitionKeyValue) {
    const item = this.items.get(String(partitionKeyValue));
    return item ? structuredClone(item) : null;
  }

  // DynamoDB Query on the partition key returns every item under that key.
  // This table stores one item per key, so the result is 0 or 1 items, but
  // the array shape matches the real Query API.
  query(partitionKeyValue) {
    const item = this.get(partitionKeyValue);
    return item ? [item] : [];
  }

  // Test / inspection helper, not part of the DynamoDB surface.
  scan() {
    return [...this.items.values()].map((i) => structuredClone(i));
  }
}

function createReturnsTable() {
  return new InMemoryTable({ name: 'ReturnLoopReturns', partitionKey: 'returnId' });
}

// ---------------------------------------------------------------------------
// Refund rules
// ---------------------------------------------------------------------------

function daysBetween(fromISO, toISO) {
  const from = new Date(fromISO);
  const to = new Date(toISO);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new Error('invalid date for refund calculation');
  }
  return Math.floor((to.getTime() - from.getTime()) / 86_400_000);
}

// Full refund within 30 days of purchase; after that a 15% restocking fee
// is deducted. Damaged items are not refunded (they are rejected instead).
function calculateRefund({ priceCents, purchaseDate, requestDate, condition }) {
  if (!Number.isInteger(priceCents) || priceCents < 0) {
    throw new Error('priceCents must be a non-negative integer (cents)');
  }
  if (condition === 'damaged') {
    return { refundCents: 0, restockingFeeCents: 0, daysSincePurchase: daysBetween(purchaseDate, requestDate), rule: 'damaged_no_refund' };
  }
  const days = daysBetween(purchaseDate, requestDate);
  if (days <= FREE_RETURN_WINDOW_DAYS) {
    return { refundCents: priceCents, restockingFeeCents: 0, daysSincePurchase: days, rule: 'full_within_30_days' };
  }
  const restockingFeeCents = Math.round(priceCents * RESTOCKING_FEE_RATE);
  return {
    refundCents: priceCents - restockingFeeCents,
    restockingFeeCents,
    daysSincePurchase: days,
    rule: 'minus_restocking_after_30_days',
  };
}

// ---------------------------------------------------------------------------
// Inspection task (Retry / Catch semantics)
// ---------------------------------------------------------------------------

class TransientInspectionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'TransientInspectionError';
    this.retryable = true;
  }
}

// Simulates a warehouse inspection service that can fail transiently.
// `inspectionFailuresBeforeSuccess` is a test / chaos hook: that many
// attempts fail with a retryable error before a real result comes back.
function inspectItem(record, payload) {
  const failures = payload.inspectionFailuresBeforeSuccess ?? 0;
  let lastError = null;
  for (let attempt = 1; attempt <= INSPECTION_MAX_ATTEMPTS; attempt += 1) {
    try {
      if (attempt <= failures) {
        throw new TransientInspectionError(`inspection scanner unavailable (attempt ${attempt})`);
      }
      const condition = payload.condition ?? 'good';
      if (condition !== 'good' && condition !== 'damaged') {
        throw new Error(`unknown inspection condition: ${condition}`);
      }
      return {
        condition,
        damageReason: condition === 'damaged' ? (payload.damageReason ?? 'unspecified damage') : null,
        damageCode: condition === 'damaged' ? (payload.damageCode ?? REASON_CODES.DAMAGED_ITEM) : null,
        attempts: attempt,
      };
    } catch (err) {
      lastError = err;
      if (!err.retryable || attempt === INSPECTION_MAX_ATTEMPTS) throw err;
      // Retry policy from STEP_FUNCTION_DEFINITION applies; local emulation
      // retries immediately instead of sleeping for IntervalSeconds.
    }
  }
  throw lastError; // unreachable, keeps control flow explicit
}

// ---------------------------------------------------------------------------
// Workflow engine
// ---------------------------------------------------------------------------

function workflowError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function createReturn(table, input, now = new Date()) {
  if (!input || typeof input !== 'object') throw workflowError('VALIDATION', 'return payload is required');
  const { customerId, orderId, item } = input;
  if (!customerId || !orderId || !item) {
    throw workflowError('VALIDATION', 'customerId, orderId and item are required');
  }
  if (!Number.isInteger(item.priceCents) || item.priceCents < 0 || !item.purchaseDate) {
    throw workflowError('VALIDATION', 'item.priceCents (integer cents) and item.purchaseDate are required');
  }
  const requestDate = input.requestDate ?? now.toISOString();
  const record = {
    returnId: input.returnId ?? `ret_${randomUUID()}`,
    customerId,
    orderId,
    item: { sku: item.sku ?? 'unknown', priceCents: item.priceCents, purchaseDate: item.purchaseDate },
    reason: input.reason ?? REASON_CODES.CUSTOMER_REQUEST,
    requestedOutcome: input.requestedOutcome ?? 'refund', // 'refund' | 'exchange'
    state: 'Requested',
    requestDate,
    inspection: null,
    refund: null,
    rejection: null,
    processedTokens: [],
    history: [{ state: 'Requested', at: requestDate, token: null, note: 'return requested' }],
  };
  return table.put(record);
}

// Advance one step. Idempotent: a repeated `token` is a no-op that returns
// the current record with idempotentReplay=true and adds no history.
function advanceReturn(table, returnId, payload, now = new Date()) {
  if (!payload || !payload.toState) throw workflowError('VALIDATION', 'toState is required');
  if (!payload.token) throw workflowError('VALIDATION', 'token is required for idempotent advance');

  const record = table.get(returnId);
  if (!record) throw workflowError('NOT_FOUND', `return ${returnId} not found`);

  if (record.processedTokens.includes(payload.token)) {
    return { record, idempotentReplay: true };
  }

  const { toState } = payload;
  const allowed = ALLOWED_TRANSITIONS[record.state] ?? [];
  if (!allowed.includes(toState)) {
    throw workflowError(
      'INVALID_TRANSITION',
      `cannot move from ${record.state} to ${toState}; allowed: ${allowed.join(', ') || '(terminal)'}`,
    );
  }

  const at = (payload.at ?? now).toISOString ? (payload.at ?? now).toISOString() : String(payload.at ?? now);
  let note = `advanced to ${toState}`;

  if (toState === 'Inspected') {
    try {
      record.inspection = inspectItem(record, payload);
      note = `inspection complete: condition=${record.inspection.condition}, attempts=${record.inspection.attempts}`;
    } catch (err) {
      // Catch: States.ALL -> Rejected, with the error recorded on the item.
      record.state = 'Rejected';
      record.rejection = {
        reasonCode: REASON_CODES.INSPECTION_FAILED,
        detail: err.message,
        at,
      };
      record.refund = { refundCents: 0, restockingFeeCents: 0, rule: 'inspection_failed_no_refund' };
      record.processedTokens.push(payload.token);
      record.history.push({ state: 'Rejected', at, token: payload.token, note: `catch: inspection failed after retries (${err.message})` });
      table.put(record);
      return { record, idempotentReplay: false, caught: true };
    }
  }

  if (record.state === 'Inspected' && record.inspection) {
    if (record.inspection.condition === 'damaged' && toState !== 'Rejected') {
      throw workflowError('INVALID_TRANSITION', 'damaged items can only move from Inspected to Rejected');
    }
    if (record.inspection.condition === 'good' && toState === 'Rejected' && !payload.forceRejectGoodItem) {
      throw workflowError('INVALID_TRANSITION', 'an undamaged item cannot be Rejected without forceRejectGoodItem');
    }
  }

  if (toState === 'Refunded') {
    record.refund = calculateRefund({
      priceCents: record.item.priceCents,
      purchaseDate: record.item.purchaseDate,
      requestDate: record.requestDate,
      condition: record.inspection?.condition ?? 'good',
    });
    note = `refund issued: ${record.refund.refundCents} cents (${record.refund.rule})`;
  }

  if (toState === 'Rejected') {
    const damaged = record.inspection?.condition === 'damaged';
    record.rejection = {
      reasonCode: damaged ? (record.inspection.damageCode ?? REASON_CODES.DAMAGED_ITEM) : (payload.reasonCode ?? REASON_CODES.DAMAGED_ITEM),
      detail: damaged ? record.inspection.damageReason : (payload.detail ?? 'rejected'),
      at,
    };
    record.refund = { refundCents: 0, restockingFeeCents: 0, rule: 'rejected_no_refund' };
    note = `rejected: ${record.rejection.reasonCode} (${record.rejection.detail})`;
  }

  if (toState === 'Exchanged') {
    record.refund = { refundCents: 0, restockingFeeCents: 0, rule: 'exchange_no_refund' };
    note = 'exchange shipment created';
  }

  record.state = toState;
  record.processedTokens.push(payload.token);
  record.history.push({ state: toState, at, token: payload.token, note });
  table.put(record);
  return { record, idempotentReplay: false };
}

function getReturn(table, returnId) {
  return table.get(returnId);
}

module.exports = {
  STATES,
  TERMINAL_STATES,
  ALLOWED_TRANSITIONS,
  STEP_FUNCTION_DEFINITION,
  INSPECTION_MAX_ATTEMPTS,
  RESTOCKING_FEE_RATE,
  FREE_RETURN_WINDOW_DAYS,
  REASON_CODES,
  InMemoryTable,
  createReturnsTable,
  calculateRefund,
  daysBetween,
  inspectItem,
  TransientInspectionError,
  createReturn,
  advanceReturn,
  getReturn,
};
