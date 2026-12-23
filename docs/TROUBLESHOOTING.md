# Troubleshooting

Start with `sudo ./install.sh check`, the Overview page, and **Messages** in the portal: each message shows why it was accepted, held or
refused, and what the backend answered.

## Mail that bypasses the gateway

**Was it bypassed?** Mail that came through has the header `X-AlgoMail-Gateway: gateway.contoso.com`. Look at the message source in
Outlook or Gmail. If the header is missing, read the lowest `Received` lines for the way it took.

| Cause | Fix |
|---|---|
| The backend is not locked | [MICROSOFT365.md](MICROSOFT365.md#3-lock-it-refuse-mail-that-skips-the-gateway), [GOOGLE-WORKSPACE.md](GOOGLE-WORKSPACE.md) |
| An old MX record is left, perhaps with a lower priority | Remove it. `dig MX contoso.com` must show only the gateway |
| Microsoft 365: the connector is type OnPremises, or its SenderDomains is not `*` | Only a Partner connector with `*` restricts |
| Microsoft 365: another connector covers the sender | `Get-InboundConnector \| ft Name,ConnectorType,SenderDomains,RestrictDomainsToIPAddresses,Enabled` |
| Another tenant or service of yours has a connector of its own | Intended or not, that is a second door; review it |
| Internal mail, Teams or SharePoint notifications | Never pass the gateway. That is normal |
| It did come through, but in monitor mode | The status header says `monitor`. Switch the domain to enforcing |

To watch attempts in Microsoft 365: Exchange admin center, Reports, Mail flow, "Inbound messages report", with connector type "No connector".
A mail flow rule that quarantines outside mail without the header `X-AlgoMail-Gateway` is a useful alarm, but no lock: a spammer can write
that header.

## Accepted mail does not arrive

Open the message in the portal and read **Backend**.

| Answer | Meaning |
|---|---|
| `550 5.7.51 TenantInboundAttribution` | The connector does not know the gateway's address or certificate. Compare the server's **outgoing** address (`curl -4 ifconfig.me`) with the connector |
| `550 5.7.64 … Relay Access Denied` | The domain is not an accepted domain of the tenant, or the host belongs to another tenant |
| `550 5.7.606`–`5.7.649 banned sending IP` | Microsoft blocks the server's address: https://sender.office.com |
| `451 4.7.500`, `4.7.650` | Microsoft slows down a new address. It settles; retries are automatic |
| Certificate errors | The host name does not match. Use the real name, or TLS "any certificate" on a private network |
| Connection timeout | Outgoing port 25 is blocked by your provider, or by the backend's firewall |
| `sent`, but not in the inbox | Look at the backend's quarantine and message trace. Is ARC trust set, and Enhanced Filtering on? |

Nothing is lost meanwhile. After a fix, saving the backend on the domain's page or **Try the backend again** sends at once.

## A known sender is held

- "could not be verified": their mail passes neither SPF nor DKIM. They should fix it; until then, tick "Accept without proof" on the entry.
- A mailing list or forwarder broke the signature: add the forwarder under Settings, Trusted forwarders (ARC).
- An answer to your mail was held: do copies of outgoing mail arrive? The Overview shows the last one.
- Otherwise ask **Lists, Which rule applies?**

## Senders cannot pay or get no link

- The message shows why no link was mailed. See [OPERATIONS.md](OPERATIONS.md#who-gets-a-payment-link).
- **Check the payment address** on the domain's page: for USDC, the account must have opted in.
- Links land in spam: check reverse DNS and the gateway's own SPF, DKIM and DMARC records with `install.sh check`.
- Paid, but still held: is the 0.1 ALGO service fee there too? The payment page says what is missing. A payment without the note can be
  neither matched nor refunded automatically; release the message by hand and find the payment by its transaction id.

## All mail is delayed

`451 4.3.0 Temporary failure` in Postfix's log means that the gateway process or the database does not answer: `install.sh logs gateway`, `logs db`.
`451` for a new recipient means that the backend cannot be asked whether they exist.

## Certificates

`install.sh logs certbot`. The A records must exist and port 80 must be open. After a fix: `sudo ./install.sh certs`.
