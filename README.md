# Wallet API

A small wallet API where users can hold naira (NGN) or dollars (USD), deposit
money and send it to each other. I built it to learn how payment systems make
sure money is never lost or counted twice, especially when many requests
arrive at the same time or a request is retried.

Built with TypeScript, Node.js, Express and PostgreSQL (using the `pg` driver
directly, so I could write and understand the SQL myself).

I wrote about what I learned building this on Medium:
[Building a Wallet API with Node and PostgreSQL: Ledgers, Locks and Currencies](https://medium.com/@ifeoluwaadeyemo05/building-a-wallet-api-with-node-and-postgresql-ledgers-locks-and-currencies-15c05ac3499c)

## What it does

- Create NGN or USD accounts, deposit money and transfer between accounts
- Records every transfer in a ledger (one debit and one credit for each transfer)
- Stops an account from going below zero, even when many transfers hit it at once
- Makes retries safe: sending the same request again with the same `Idempotency-Key` does not move money twice
- Converts between NGN and USD at a fixed rate stored in the database
- Deposits and withdrawals in naira through Paystack (test mode)

## Endpoints

| Endpoint | What it does |
|---|---|
| `POST /accounts` | Create an account: `{ "currency": "NGN" }` |
| `GET /accounts/:id` | Get an account and its balance |
| `POST /accounts/:id/deposits` | Deposit money: `{ "amount": "500000" }` |
| `POST /transfers` | Send money: `{ "from_account_id", "to_account_id", "amount" }` |
| `POST /accounts/:id/paystack-deposits` | Start a Paystack deposit: `{ "amount", "email" }`, returns a checkout link |
| `POST /accounts/:id/withdrawals` | Withdraw to a bank: `{ "amount", "bank_code", "account_number", "account_name" }` |
| `GET /payments/:reference` | Check a Paystack deposit or withdrawal |
| `POST /payments/:reference/verify` | Ask Paystack for the result, if the webhook can't reach you |
| `POST /webhooks/paystack` | Where Paystack reports results (signed) |

Deposits, transfers and withdrawals need an `Idempotency-Key` header. Amounts are in kobo
or cents, so `"500000"` means ₦5,000. If the two accounts in a transfer use
different currencies, the amount is converted at the rate stored in the
database.

`POST /accounts/:id/deposits` adds money directly, for testing. Real money
comes in through Paystack, which only handles naira here, so Paystack
deposits and withdrawals work for NGN accounts only.

## Paystack

Paystack runs in test mode, so no real money moves, but the flow is the same
as live:

- **Deposits.** The API asks Paystack for a checkout link. The account is
  credited only when Paystack confirms the payment, either through a webhook
  or a call to the verify endpoint.
- **Withdrawals.** The money leaves the balance straight away and waits in a
  hold account while Paystack sends it to the bank. If the transfer fails, it
  goes back to the user.
- **Webhooks** are checked with their HMAC-SHA512 signature, so nobody can fake
  a "payment succeeded" message.
- **Repeated webhooks** are safe. Paystack retries them, so each payment's
  reference is stored and a result is only applied once.

I tested deposits end to end with a real Paystack test account: create a
checkout, pay with a test card, verify, and the account was credited once.
Withdrawals are tested against a fake Paystack server, because Paystack only
allows payouts for registered businesses (my test account was refused with
"You cannot initiate third party payouts as a starter business", and the money
went back to the balance as it should).

To try it, add your Paystack test secret key to `.env`. Paystack can't reach
`localhost`, so either call the verify endpoint after paying, or use a tunnel
like ngrok and set the webhook URL in your Paystack dashboard to
`https://<your-tunnel>/webhooks/paystack`.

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
- **Webhooks.** A payment provider tells your server the result later. You
  have to check the message really came from them, and expect it more than
  once.

## Testing

I wrote test scripts for each part. The main one sends 100 requests at the
same time (normal transfers, conversions, transfers that should fail, and
repeated requests) and then checks that:

- no money was created or lost
- no account went below zero
- repeated requests only moved money once

It passed 10 runs in a row. Before I added locking, a similar test let an
account go below zero, which is how I saw why locking is needed.

The Paystack test runs against a fake Paystack server, so it needs no key. It
sends forged webhooks, the same webhook several times at once, failed and
reversed transfers, and retried withdrawals.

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
npm run test:paystack  # deposits and withdrawals against a fake Paystack
npm run reconcile      # checks that all balances add up
```
