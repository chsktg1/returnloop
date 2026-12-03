# ReturnLoop

A retail returns workflow service in plain Node.js (standard library only, no
npm dependencies), built for a Nike Software Engineer II style stack: a
React-facing REST API, an API-first microservice shape, and a workflow modeled
on AWS Lambda, Step Functions, and DynamoDB.

A return moves through an explicit state machine:

```
Requested -> LabelIssued -> InTransit -> Received -> Inspected
                                                        -> Refunded
                                                        -> Rejected
                                                        -> Exchanged
```

## Run it

```bash
node src/server.js          # listens on PORT (default 3000)
node --test                 # runs the full test suite
```

Requires Node 20+ (developed and verified on Node v24.22.1). Nothing to
install: there is no `package.json` dependency list because there are no
dependencies.

## API

| Method | Route | What it does |
| --- | --- | --- |
| POST | `/returns` | Create a return in state `Requested`. Body: `customerId`, `orderId`, `item: { sku, priceCents, purchaseDate }`, optional `requestDate`, `requestedOutcome` (`refund` or `exchange`) |
| POST | `/returns/:id/advance` | Advance one step. Body: `toState`, `token` (required, idempotency), plus step inputs such as `condition` / `damageReason` for the inspection step |
| GET | `/returns/:id` | Fetch the return, including its full `history` array |
| GET | `/health` | Liveness check |

Errors: `400` validation, `404` unknown return, `409` invalid transition.

Example:

```bash
curl -X POST localhost:3000/returns -H 'content-type: application/json' -d '{
  "customerId": "cust_1", "orderId": "ord_1",
  "item": { "sku": "SHOE-001", "priceCents": 10000, "purchaseDate": "2026-01-01T00:00:00.000Z" },
  "requestDate": "2026-01-11T00:00:00.000Z"
}'
curl -X POST localhost:3000/returns/<id>/advance -H 'content-type: application/json' \
  -d '{"toState": "LabelIssued", "token": "step-1"}'
```

## How it maps to the AWS concepts in the job description

| ReturnLoop piece | AWS / production analogue |
| --- | --- |
| `STEP_FUNCTION_DEFINITION` in `src/workflow.js` | An Amazon States Language definition for Step Functions: named states, a `Task` for inspection, a `Choice` for the outcome, terminal states |
| Retry on the `Inspected` task | Step Functions `Retry` policy: `TransientInspectionError`, `MaxAttempts: 3`, backoff rate 2.0 |
| Catch on the `Inspected` task | Step Functions `Catch` (`States.ALL`): after retries are exhausted the execution routes to `Rejected` with reason code `INSPECTION_FAILED` and the error stored on the item |
| Transition handlers in `src/workflow.js` | Lambda task handlers: pure functions of (record, payload) that return the next record, no I/O of their own |
| `InMemoryTable` (`get` / `put` / `query`) | DynamoDB table with a partition key (`returnId`); `query` returns the Query-style array result |
| `src/server.js` (`node:http`) | The REST front door an API Gateway + Lambda service would expose; a React front end would call exactly these routes |
| Transition `token` on every advance | Idempotency keys, the same pattern payment and order APIs use so a retried request cannot double-apply a step |
| `node:test` suite | Jest-style unit/integration tests (this repo uses the built-in runner instead of Jest so it runs with zero installs) |

## Business rules

- Refund math is in integer cents, based on days between purchase and the
  return request:
  - Day 30 or earlier: full refund.
  - After day 30: refund minus a 15% restocking fee.
  - Example from the tests: $100.00 on day 10 refunds $100.00; on day 45 it
    refunds $85.00 with a $15.00 restocking fee.
- Damaged items: inspection records `condition: "damaged"` with a damage
  reason and code (`DAMAGED_ITEM`). A damaged item can only move to
  `Rejected`, never to `Refunded`, and refunds $0.
- Invalid transitions are rejected and leave the record untouched (no state
  change, no history entry, token not consumed).
- Idempotency: repeating an advance with the same `token` returns the current
  record with `idempotentReplay: true` and adds no history entry.
- Every successful step appends `{ state, at, token, note }` to `history`, so
  `GET /returns/:id` returns the complete audit trail.

## Tests

`node --test` — verified result on Node v24.22.1:

```
tests 10, pass 10, fail 0
```

Coverage:

1. Happy path to `Refunded` with a full refund inside 30 days
2. Damaged item rejected with reason code, $0 refund, refund attempt blocked
3. Refund math: day 10 full vs day 45 minus 15% restocking fee
4. Invalid transition blocked, state and history unchanged
5. Duplicate advance token is a no-op
6. State history complete and in order
7. Inspection retry: one transient failure, succeeds on attempt 2
8. Inspection catch: failures past `MaxAttempts` route to `Rejected`
9. Good item exchanged instead of refunded
10. End-to-end REST API over real HTTP (create, advance, 409 on a bad step,
    fetch with history, 404 on a missing return)

The server was also smoke-tested live with curl: `POST /returns` returned
`201`-style JSON with state `Requested` (the HTTP test in the suite asserts
the exact status codes).

## Honest limits

- The store is in memory. Restarting the server loses every return; there is
  no persistence, no TTL, and no concurrency control beyond Node's single
  thread. A real deployment would swap `InMemoryTable` for DynamoDB.
- The workflow engine is a local emulation. `STEP_FUNCTION_DEFINITION` is a
  real data structure the engine enforces (transitions, Retry, Catch), but
  nothing is deployed to Step Functions, retries happen immediately instead
  of after a backoff wait, and there is no execution ARN, logging, or
  redrive.
- No real AWS anywhere: no Lambda, no API Gateway, no IAM, no credentials.
- No auth, no rate limiting, no label carrier, no payment provider. Refunds
  are computed amounts on the record, not money movement.
- The inspection "scanner failure" hook (`inspectionFailuresBeforeSuccess`)
  exists so Retry/Catch can be tested deterministically; a real service
  would get those failures from an actual downstream call.
- Money is integer cents and dates are compared in whole UTC days; there is
  no timezone or business-day handling for the 30-day window.
