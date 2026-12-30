# Wallet API

A small wallet API where users can hold naira (NGN) or dollars (USD), deposit
money and send it to each other. I built it to learn how payment systems make
sure money is never lost or counted twice, especially when many requests
arrive at the same time or a request is retried.

Built with TypeScript, Node.js, Express and PostgreSQL (using the `pg` driver
directly, so I could write and understand the SQL myself).

## What it does

- Create NGN or USD accounts, deposit money and transfer between accounts
- Records every transfer in a ledger (one debit and one credit for each transfer)
- Stops an account from going below zero, even when many transfers hit it at once
- Makes retries safe: sending the same request again with the same `Idempotency-Key` does not move money twice
- Converts between NGN and USD at a fixed rate stored in the database

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /accounts` | Create an account: `{ "currency": "NGN" }` |
| `GET /accounts/:id` | Get an account and its balance |
| `POST /accounts/:id/deposits` | Deposit money: `{ "amount": "500000" }` |
| `POST /transfers` | Send money: `{ "from_account_id", "to_account_id", "amount" }` |

Deposits and transfers need an `Idempotency-Key` header. Amounts are in kobo
or cents, so `"500000"` means ₦5,000. If the two accounts in a transfer use
different currencies, the amount is converted at the rate stored in the
database.

## What I learned building it

- **Store money as whole numbers.** Amounts are saved in kobo/cents, not
  decimals, to avoid rounding errors.
- **Every transfer has two sides.** Money leaves one account and enters
  another, so the ledger always adds up.
- **Transactions.** All the steps of a transfer are saved together or not at
  all. If something fails halfway, nothing is saved.
- **Locking.** Two transfers from the same account at the same time could both
  spend the same money. Locking the account rows (`SELECT ... FOR UPDATE`)
  makes them take turns.
- **Idempotency keys.** If a request succeeds but the reply is lost, the
  client can retry with the same key and the money still moves only once.
- **Currency conversion.** Money passes through a conversion account for each
  currency, so naira and dollars each stay balanced on their own.

## Testing

I wrote test scripts for each part. The main one sends 100 requests at the
same time (normal transfers, conversions, transfers that should fail, and
repeated requests) and then checks that:

- no money was created or lost
- no account went below zero
- repeated requests only moved money once

It passed 10 runs in a row. Before I added locking, a similar test let an
account go below zero, which is how I saw why locking is needed.

## Running it

You need Node.js 20+ and Docker.

```
docker compose up -d
npm install
cp .env.example .env
npm run db:migrate
npm run dev
```

The API runs on `http://localhost:4000`. [requests.http](requests.http) has
example requests you can send from VS Code.

To run the tests:

```
npm test               # all tests
npm run test:load      # the 100-request test
npm run reconcile      # checks that all balances add up
```

## What I'd like to add next

- Login, so only the owner can use an account
- Rate limiting, using my [rate limiter project](https://github.com/Ifeoludev/Distributed-rate-limiter)
- Live exchange rates and more currencies
- Withdrawals
