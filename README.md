# DropQueue

**A limited-stock merch drop that can't oversell, even when hundreds of people click "Buy" at the same moment.**

**Live demo: https://dm6kzsfgxhkta.cloudfront.net**

The storefront is a rebuild of the **DePaul UMMA × arkhived 2025–2026 merch drop**, which I designed and sold: the Ummati Knit Sweater and the Patchwork Zip Up Hoodie, $40 each, pre-order only. DropQueue is the backend a drop like that needs when everyone shows up at once. Payments in the demo are simulated: no money is charged and nothing ships.

Built with React + TypeScript, AWS Lambda (TypeScript and Go), Amazon SQS, AWS Step Functions, Amazon DynamoDB, API Gateway, S3 + CloudFront, and AWS CDK.

## The problem

You announce "50 sweaters, go!" and 500 people tap Buy within a few seconds. A naive backend reads `stock = 1`, two requests both see it, both decrement, and you've sold 51 sweaters. You also don't want the checkout API to fall over under the spike.

## How DropQueue solves it

```mermaid
flowchart LR
  U[React app<br/>S3 + CloudFront] -->|POST /orders| API[API Gateway]
  API --> PO[placeOrder Lambda]
  PO -->|status PENDING| ORD[(Orders table)]
  PO --> Q[[SQS queue]]
  Q -->|batches of 10| SW[startWorkflow Lambda]
  Q -. 3 failures .-> DLQ[[Dead-letter queue]]
  SW -->|1 run per order| SF{{Step Functions}}
  SF --> R[reserve Lambda - Go<br/>conditional transaction]
  R --> DR[(Drops table)]
  SF --> P[chargePayment Lambda]
  SF -->|confirm / release stock| ORD
  U -->|GET /orders/id, poll| API
```

1. **Accept fast, process carefully.** `placeOrder` only writes a `PENDING` order (product + size) and drops a message on SQS, then returns `202 Accepted`. The spike lands on the queue, not on the inventory.
2. **SQS absorbs the burst.** `startWorkflow` reads up to 10 messages at a time and starts one Step Functions execution per order. The execution is *named after the orderId*, so if SQS delivers a message twice (it's "at least once"), the second start is rejected. That makes it idempotent.
3. **Step Functions runs the order.** Reserve inventory, then charge payment, then confirm. If payment is declined, it puts the unit back and marks the order `PAYMENT_FAILED`. If stock ran out, the order becomes `SOLD_OUT`. The confirm and release steps talk to DynamoDB directly (SDK integrations), with no Lambda needed.
4. **The anti-overselling trick (Go Lambda).** `services/reserve/main.go` runs one DynamoDB transaction with two conditional writes:
   - `stock = stock - 1` **only if** `stock > 0`
   - order `status = RESERVED` **only if** `status = PENDING`

   DynamoDB checks the condition and applies the write atomically, so stock can never go below zero no matter how many workflows run in parallel. The second condition makes retries safe.
5. **Retries with jitter, and no order left behind.** Every step retries busy errors (Lambda throttling, DynamoDB transaction conflicts) up to 8 times with exponential backoff and *full jitter*, so competing orders spread out instead of colliding again in lockstep. If payment still fails, the workflow catches it and puts the unit back. If the reservation still fails, the order is marked `FAILED` (no stock was taken, because the transaction is all-or-nothing).
6. **The front end polls** `GET /orders/{id}` every 1.5 s and shows the order move through its states.

### Order states
`PENDING → RESERVED → CONFIRMED`, or `PENDING → SOLD_OUT`, or `PENDING → RESERVED → PAYMENT_FAILED` (stock released), or `PENDING → FAILED` (gave up after retries, nothing charged or reserved).

## Proving it works

`infra/scripts/loadtest.ts` sends 500 orders with 100 in flight at once against 50 sweaters, retries busy responses like a real browser would, waits for every accepted order to finish, and checks that **confirmed orders + stock left = starting stock**.

```
npx tsx scripts/loadtest.ts <ApiUrl> 500 100
```

Real output against the live deployment (December 8, 2026):

```
Ummati Knit Sweater. Start: 50/50 in stock. Sending 500 orders, 100 at a time…
Accepted 419, turned away as sold out 80, errors 1 in 19745 ms
(API was busy 1300 times; those requests were retried with backoff)
419/419 orders finished
CONFIRMED 50 · SOLD_OUT 363 · PAYMENT_FAILED 6 · FAILED 0
Stock left: 0. Total time 28.3 s
PASS: no overselling, every unit accounted for.
```

Exactly 50 sold, 0 left, every accepted order reached a final state. I also checked this directly in DynamoDB: the run created exactly 419 orders (the 1 error was a request that stayed throttled through all its retries, and created nothing), and no workflow run failed.

### What the load test caught

The first runs didn't pass, and the reasons were worth fixing:

- **New AWS accounts can only run 10 Lambdas at once** (the usual default is 1,000). Under 100 parallel buyers, most requests got `429`/`503` before reaching any code. The load test now retries those two codes with backoff, which is safe because they mean the request never ran.
- **Orders stuck forever.** Under heavy contention, DynamoDB rejected some competing transactions (`TransactionConflictException`), and the workflow's 3 retries ran out. 7 orders stayed `PENDING` forever, and 1 reserved sweater was never sold or released. Inventory still added up (nothing oversold), but buyers would never have heard back. The fix was jittered retries on every step, plus catch paths that release stock or mark the order `FAILED`.
- **Stale stock reads.** `getDrop` used DynamoDB's default eventually consistent read, so the stock count could lag right after a change. It now uses a strongly consistent read.

## Repo layout

| Path | What it is |
|---|---|
| `infra/lib/dropqueue-stack.ts` | All AWS infrastructure as code (CDK), including the two products |
| `infra/lambda/*.ts` | TypeScript Lambdas: placeOrder, getOrder, getDrop, startWorkflow, chargePayment |
| `services/reserve/main.go` | Go Lambda: the atomic inventory reservation |
| `web/` | React + TypeScript storefront (Vite) |
| `infra/scripts/` | Load test and stock reset |

## Deploy it yourself

You need: an AWS account, AWS CLI v2, Node 22+, Go 1.26+.

```bash
aws login --profile dropqueue        # short-lived credentials for an IAM user, no access keys on disk
export AWS_PROFILE=dropqueue
cd infra
npm install
npx cdk bootstrap                    # once per account + region
npm run deploy                       # builds Go + React, then deploys; prints SiteUrl and ApiUrl
```

Reset both products for another demo: `npx tsx scripts/reset.ts <DropsTableName> 50`
Tear everything down: `npm run destroy`

## Design choices and limits

- **Payment is simulated.** `chargePayment` approves 90% of charges at random, so the release-stock path actually runs. No card data exists anywhere.
- **Stock is per product, not per size.** The size is recorded on the order. Per-size stock would mean one Drops row per product and size.
- **No login.** Buyer is a free-text name. A real version would use Cognito and limit one order per user.
- **Throttled API** (100 req/s, burst 200) so a public demo can't run up a bill. Orders auto-expire after 3 days (DynamoDB TTL).
- **Polling, not WebSockets.** Simple and good enough for a demo. API Gateway WebSockets would be the next step.
- Standard (not Express) Step Functions, so each order's run is visible step by step in the AWS console.
