# API

Everything the portal does goes through this API. Make a token under **Access**, and send it as `Authorization: Bearer am_…`. A "viewer" token can only
read. Errors are `{"error": "…", "message": "…"}` with a fitting status. Lists take `page` and `q`, and answer `{"items": […], "more": true}`.
300 requests a minute per address.

| Method and path (after `/api/admin`) | |
|---|---|
| `GET /overview` | Problems, counters per day, income |
| `GET, POST /domains`; `GET, PATCH, DELETE /domains/:id` | `{"name", "backendHosts": […], "backendPort", "backendTls", "payToAlgorand", "postageUsdc", "postageAlgo", "contactAddress", "mode", …}`; DELETE needs `{"confirm": "<name>"}` |
| `POST /domains/:id/test` | `{"recipient"}`: talks to the backend now |
| `GET /domains/:id/senders` | Who wrote to this domain, by sender domain: `messages`, `stopped` (held or refused, or would have been), `refused`, `verified`, `public`, `rule`. `show=open` (default: no rule yet), `stopped` or `all`. `of=gmail.com`: the single addresses there. The worker counts in the background, every minute or, with millions of messages, less often: `counted_at` says when (`null`: not yet), `days` how far back. `rule` is always current. Save a choice with `POST /lists/import` |
| `GET, POST /mailboxes`; `PATCH, DELETE /mailboxes/:id` | POST: `{"addresses": […]}`. PATCH: `{"active", "digest", "postage": {"postageMode": "inherit"\|"custom"\|"off", "postageUsdc", "postageAlgo"}, "entraOid"}` |
| `POST /mailboxes/entra` | `{"links": [{"address", "oid"}]}`: who may open which mailbox in the Outlook add-in, see [OUTLOOK.md](OUTLOOK.md) |
| `GET, POST /lists`; `DELETE /lists/:id` | POST: `{"action": "allow"\|"block", "pattern", "domainId" or "mailbox", "subdomains", "locked", "allowUnauthenticated", "note"}`. Neither domainId nor mailbox: whole organization |
| `POST /lists/import` | `{"action", "text", "domainId" or "mailbox"}`, one pattern per line |
| `POST /lists/test` | `{"sender", "recipient", "verified"}`: which rule applies |
| `GET, POST /correspondents`; `DELETE /correspondents/:id` | POST: `{"domainId", "addresses": […]}` |
| `GET /messages?status=held` | Also `released`, `blocked`, `expired`, `undelivered`, `all` |
| `POST /messages/:id/release`, `/retry`, `/delete` | |
| `GET /payments`, `GET /payments.csv` | |
| `GET, PUT /settings`; `GET /audit` | |

```bash
# A rule for one mailbox
curl -sX POST https://mail.contoso.com/api/admin/lists -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"action":"allow","pattern":"*@partner.example","mailbox":"bob@contoso.com"}'
```

**Correspondents from a Microsoft 365 message trace**, if you cannot send copies of outgoing mail, or to start with the past days:

```powershell
$addresses = Get-MessageTraceV2 -StartDate (Get-Date).AddDays(-10) -EndDate (Get-Date) -ResultSize 5000 |
  Where-Object SenderAddress -like '*@contoso.com' | Select-Object -ExpandProperty RecipientAddress -Unique
Invoke-RestMethod https://mail.contoso.com/api/admin/correspondents -Method Post -ContentType application/json `
  -Headers @{ Authorization = "Bearer $token" } -Body (@{ domainId = '…'; addresses = @($addresses) } | ConvertTo-Json)
```

## Outlook add-in

`/api/me/lists`, `/whitelist`, `/blacklist`, `/held` and `/settings` with a Microsoft Entra ID token: see [OUTLOOK.md](OUTLOOK.md).

## x402, for software agents

No account or token. Prices are in USDC on Algorand (`exact` scheme, x402 version 2). Any x402 client can handle the `402` answer.

- `POST /api/x402/send` with `{"to", "subject", "text" or "html", "reply_to", "from_name"}` sends a new email. The first answer is `402` with the
  `PAYMENT-REQUIRED` header; repeat the request with `PAYMENT-SIGNATURE`. A recipient that blocks you answers `422` before you pay.
- `POST /api/x402/pay/<token>` pays for a held email. The address is on its payment page.
- `202` means that the payment is still being confirmed. Do not pay again; repeat the same request later.
