# AlgoMail Enterprise

A self-hosted email gateway that stands in front of a company's existing mail system. It receives all inbound mail,
lets known senders through at once, refuses clear spam, and asks legitimate strangers for a small postage paid on
Algorand. When the payment confirms, the original email goes to your mail server. Mailboxes stay where they are:
Microsoft 365, Google Workspace, on-premises Exchange, or any SMTP server.

- **Known senders pay nothing.** Allow and block lists for the organization, for each domain and for each user, with
  addresses, domains and patterns. People your company writes to are allowed by themselves.
- **Payment in USDC or ALGO**, straight to your company's own address. The gateway knows only public addresses and never
  asks for a private key. Software agents can pay by [x402](https://www.x402.org).
- **Mail is not lost.** A sending server gets its "250 OK" only after the message is stored in PostgreSQL. Released mail
  is retried until your backend takes it.
- **Starts in monitor mode**: nothing is held, nobody is asked to pay, and every sender is collected, so that you can allow the ones
  you know with a few clicks before you switch to enforcing.
- **Bypass protection**: exact steps and a script to make Microsoft 365 or Google refuse mail that skips the gateway.
- Several domains, several backends, admin portal, self-service for users, REST API, metrics, alerts. MIT license.

## How it works

```mermaid
flowchart LR
  I([Internet]) -->|SMTP 25, TLS| P[Postfix]
  P <-->|may this recipient get mail?| G[gateway]
  P -->|whole message, before accepting it| G
  G -->|stores message and decision| D[(PostgreSQL)]
  D --> W[worker]
  W -->|accepted mail, ARC-sealed| B[Your backend<br/>M365 / Google / Exchange]
  W -->|payment links, bounces| P
  W <-->|incoming payments| A([Algorand indexer])
  B -. copy of outgoing mail .-> P
  S([Senders, admins, users]) -->|HTTPS| N[nginx + portal] --> API[api] --> D
```

What happens to a message, in this order:

| Check | Result |
|---|---|
| The recipient does not exist, or is not at a protected domain | Refused at RCPT |
| It already passed this gateway (mail loop) | Refused |
| A list entry matches: locked, then user, domain, organization | Allowed or refused |
| To postmaster@ or abuse@ | Accepted |
| It answers an email your company sent, or its sender is somebody you wrote to | Accepted |
| Verified mail from the protected domain itself | Accepted |
| It fails its own domain's DMARC policy "reject", or the spam score is too high | Refused |
| The mailbox has its postage switched off, or it is the contact address in your payment requests | Accepted |
| Anything else | Held; a verified sender gets a payment link |

"Allowed" always needs proof by SPF, DKIM, DMARC or a trusted ARC seal, so a forged sender does not profit from your
lists. Details and examples: [docs/LISTS.md](docs/LISTS.md). Design and data model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Requirements

- A Linux server with a fixed public IPv4 address, 2 CPUs, 4 GB memory, 40 GB disk, and Docker with the Compose plugin.
- Port 25 open in both directions, and ports 80 and 443 for the portal. Many cloud providers block port 25 until you ask.
- Reverse DNS (PTR) that you can set. DNS access for your domain.
- Administrator access to your mail system.
- An Algorand address for the company. To receive USDC it must have opted in to USDC (asset 31566704 on MainNet).

## Install

```bash
git clone <this repository> algomail-enterprise && cd algomail-enterprise
sudo ./install.sh                                   # asks for two host names and your email address
sudo ./install.sh create-admin you@contoso.com      # prints a link to choose a password
sudo ./install.sh dns                               # the gateway's DNS records
sudo ./install.sh check                             # tests DNS, TLS, ports and containers
```

The two names are the gateway's (`gateway.contoso.com`, the later MX target) and the portal's (`mail.contoso.com`).
Without questions, for automation:

```bash
sudo ./install.sh --gateway-host gateway.contoso.com --portal-host mail.contoso.com --email it@contoso.com --yes
```

## Protect a domain

Sign in at `https://mail.contoso.com/admin`, choose **Domains**, **Add a domain**. Its page lists these steps with your
real values filled in. **The order matters**, because each step keeps mail flowing while you do the next.

1. **Test the backend.** The gateway connects, checks TLS and asks for a recipient. No mail is sent.
2. **Send copies of outgoing mail to the gateway**, so that it knows whom you write to. Leave this running for a week or
   two before you enforce, or import addresses from a message trace.
3. **Set postage and your Algorand address**, and check the address in the portal.
4. **Change the domain's MX record** to the gateway, and remove all others. Your domain's SPF, DKIM and DMARC stay as they are.
5. **Lock the backend** a day later, so that nobody can deliver around the gateway.
6. **Watch in monitor mode, then enforce.** Before you switch, open **Choose which senders to allow** on the domain's page: it lists every
   domain and address that wrote to you, and you tick the ones that may keep writing for free.

| Backend | Guide |
|---|---|
| Microsoft 365 / Exchange Online | [docs/MICROSOFT365.md](docs/MICROSOFT365.md) |
| Google Workspace | [docs/GOOGLE-WORKSPACE.md](docs/GOOGLE-WORKSPACE.md) |
| Exchange Server, Postfix, any other | [docs/OTHER-BACKENDS.md](docs/OTHER-BACKENDS.md) |

### Microsoft 365 in short

```powershell
Connect-ExchangeOnline
# Before the MX change: ARC trust, connector (not restricting yet), Enhanced Filtering, copies of outgoing mail
./scripts/Set-AlgoMailConnector.ps1 -Stage Prepare -GatewayIP 203.0.113.7 -GatewayHost gateway.contoso.com -LearnAddress 'learn+...@gateway.contoso.com' -WhatIf
# A day after the MX change: refuse everything that does not come from the gateway
./scripts/Set-AlgoMailConnector.ps1 -Stage Lock -GatewayIP 203.0.113.7 -GatewayHost gateway.contoso.com -WhatIf
```

Without the last step anyone can send to `contoso-com.mail.protection.outlook.com` and skip the gateway.

## What a sender pays

The postage you set, plus a service fee of 0.1 ALGO to the developer of AlgoMail. With Pera Wallet both are one atomic
transaction group: both happen or neither does. The payment page shows every amount before signing. The fee does not reduce
your postage. Payments by x402 carry no service fee. Payment links themselves are ordinary email, and the gateway never
asks for postage on another gateway's payment link, so two protected companies cannot lock each other out.

## Daily work

```bash
sudo ./install.sh status              # containers
sudo ./install.sh logs gateway        # one line per decision: who, to whom, outcome, reason
sudo ./install.sh check
sudo scripts/backup.sh                # database, settings and keys in one archive
git pull && sudo ./install.sh         # update
```

| Topic | Document |
|---|---|
| Administration, monitoring, backup, updates | [docs/OPERATIONS.md](docs/OPERATIONS.md) |
| Lists and precedence | [docs/LISTS.md](docs/LISTS.md) |
| Problems, and mail that bypasses the gateway | [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) |
| Security model | [docs/SECURITY.md](docs/SECURITY.md) |
| Your own PostgreSQL, two servers, no lost mail | [docs/HA.md](docs/HA.md) |
| Outlook add-in: Microsoft sign-in for users | [docs/OUTLOOK.md](docs/OUTLOOK.md) |
| REST API and x402 | [docs/API.md](docs/API.md) |
| Differences from the personal AlgoMail | [docs/DIFFERENCES.md](docs/DIFFERENCES.md) |
| Example configurations | [examples/](examples/) |

## Development

```bash
cd server && npm ci && DB_HOST=127.0.0.1 DB_PASSWORD=test npm test    # needs an empty PostgreSQL database "algomail_test", owned by "algomail"
cd web && npm ci && npm run build
```

The tests run the real filter, relay, rules, payment and HTTP code against a real database, with simulated DNS, backend,
Algorand node and x402 facilitator.

## License

[MIT](LICENSE)
