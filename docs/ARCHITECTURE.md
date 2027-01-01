# Architecture

## Processes

| Container | Job | Network |
|---|---|---|
| `postfix` | Port 25: TLS, protocol checks, connection limits, DNS block lists. Queues only the gateway's own notices. | internet, mail |
| `gateway` | Port 10040: answers Postfix for every recipient. Port 2525: takes each whole message **before** Postfix accepts it, checks it, decides, stores. | mail, backend, egress |
| `worker` | Relays accepted mail, writes payment links and bounces, watches Algorand, daily summaries, alerts, counts for the Senders page, cleanup. Can run several times. | mail, backend, egress |
| `api` | Portal API, payment pages, x402, metrics. Has no access to the DKIM key. | backend, egress |
| `web`, `proxy`, `certbot`, `certsync` | The portal's files, HTTPS, certificates, and the certificate's way to Postfix. | proxy |
| `db` | PostgreSQL: everything that must survive. | backend (no way out) |

## The life of a message

1. Postfix gets `RCPT TO` and asks the policy service: protected domain? existing mailbox (asked of your backend, and
   cached)? not a server that is guessing addresses? If the gateway process is down, the answer is `451`, and the sending server keeps the mail.
2. Postfix takes the message and passes it on (`smtpd_proxy_filter`). The gateway checks SPF, DKIM, DMARC and ARC,
   computes a spam score, and decides for each recipient separately. Large messages take turns (`memory.ts`), and too much mail
   from strangers is answered with `450`. Mail turned away for either reason is not stored.
3. The content, one record per recipient and the jobs that follow are written **in one database transaction**. Only then
   is the answer `250`. If every recipient refuses, the answer is `550`, so the sender's server tells its user and the
   gateway never has to send a bounce to a possibly forged address. If one accepts and another refuses, the refusal is
   only visible in the portal, because SMTP allows one answer here.
4. An accepted message has a row in `outbox`. The worker takes it (`FOR UPDATE SKIP LOCKED`), seals it with ARC and hands it to
   the backend by SMTP. Failures are retried with growing pauses. Connector and configuration errors such as
   `550 5.7.64` count as temporary, because the message is not at fault.

## Payments, and exactly-once release

- Opening the payment page or sending a payment link writes a `quotes` row: asset, amount and receiver. A payment is
  measured against that, so a price change does not hurt somebody who is just paying.
- The worker asks the indexer every few seconds for transfers to the companies' addresses whose note is
  `algomail:<message id>`. A transfer is booked once (`UNIQUE (network, txid)`). Partial payments add up.
- Release is one statement, `UPDATE messages SET status = 'released' … WHERE status <> 'released'`, in the same transaction as
  `INSERT INTO outbox`, which has a unique index on (message, kind). Two workers, the payment page and an administrator can
  all try at the same moment: one wins, and there is one relay job.
- **The limit of SMTP:** if the worker's server dies in the instant between the backend's `250` and the note of it in the
  database, the message is sent again. No SMTP software can rule this out. Both copies have the same Message-ID, which
  Exchange and Gmail normally recognize.
- An x402 payment moves a message to `settling` first. If the facilitator's answer gets lost, the transaction is looked
  up on chain before anything is offered for payment again.
- A payment that arrives after the message expired still delivers it, as long as the content exists.

## Learning whom the company writes to

Your mail system sends a blind copy of outgoing mail to `learn+<secret>@<gateway>`. The gateway stores the recipients and a hash of the
Message-ID, then discards the copy. A later answer passes because its sender is known, or because its
`In-Reply-To` names one of your messages (which covers answers from another address, and bounces). Automatic answers do not
count: otherwise a spammer who triggers an out-of-office reply would be allowed.

## Data model

```mermaid
erDiagram
  domains ||--o{ mailboxes : has
  domains ||--o{ list_entries : "domain level"
  mailboxes ||--o{ list_entries : "user level"
  domains ||--o{ correspondents : knows
  domains ||--o{ messages : receives
  mailboxes |o--o{ messages : for
  contents ||--o{ messages : "one content, many recipients"
  messages ||--o{ quotes : "offered prices"
  messages ||--o{ payments : "postage"
  messages ||--o{ service_fees : "service fee"
  messages ||--o{ outbox : "relay, challenge, bounce"
  admins ||--o{ sessions : ""
  mailboxes ||--o{ sessions : ""
```

`server/migrations/001_init.sql` is the full schema, with comments. A list entry with neither domain nor mailbox applies to
the whole organization. Other tables: `settings`, `recipient_checks` (which recipients the backend knows), `sent_refs`
(hashes of sent Message-IDs), `sender_counts` and `sender_count_runs` (who wrote to each domain, counted in the background), `api_tokens`, `admin_invites`, `login_links`, `counters`, `heartbeats`, and `audit_log`, which a
trigger makes append-only.

## Code

| Path | Content |
|---|---|
| `server/src/policy.ts`, `smtp-in.ts` | Postfix's questions; the before-queue filter |
| `server/src/messages.ts`, `lists.ts`, `correspondents.ts` | The decision, storage, release |
| `server/src/mime.ts`, `spam.ts` | Parsing, sender checks, signing, ARC, score |
| `server/src/backend.ts`, `outbox.ts` | Smart hosts and the queue |
| `server/src/payments.ts`, `algorand.ts`, `x402.ts`, `pricing.ts` | Money |
| `server/src/http/` | API routes: public, auth, user, admin |
| `web/src/` | Portal (React) |
