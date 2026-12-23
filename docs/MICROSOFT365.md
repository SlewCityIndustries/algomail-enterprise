# Microsoft 365 / Exchange Online

Example values: company domain `contoso.com`, gateway `gateway.contoso.com` at `203.0.113.7`. The portal shows yours. Needed:
the Exchange Administrator role and `Install-Module ExchangeOnlineManagement`.

**The backend host** in the portal is the MX value that Microsoft gave you, `contoso-com.mail.protection.outlook.com`
(Microsoft 365 admin center, Settings, Domains, your domain, DNS records). Port 25, TLS "Required, with a valid certificate".

## 1. Before the MX change

```powershell
Connect-ExchangeOnline
./scripts/Set-AlgoMailConnector.ps1 -Stage Prepare -GatewayIP 203.0.113.7 -GatewayHost gateway.contoso.com `
  -LearnAddress 'learn+0123…@gateway.contoso.com' -WhatIf
```

Read what it would do, then run it without `-WhatIf`. By hand, it does this:

| What | Why | By hand |
|---|---|---|
| Trust the gateway's ARC seal | Microsoft believes the SPF, DKIM and DMARC results that the gateway saw | `Set-ArcConfig -Identity Default -ArcTrustedSealers "gateway.contoso.com"`. This **replaces** the list, so include existing entries. Portal: security.microsoft.com, Email authentication settings, ARC |
| Partner inbound connector, not restricting yet | Identifies the gateway | `New-InboundConnector -Name "AlgoMail gateway" -ConnectorType Partner -SenderDomains * -SenderIPAddresses 203.0.113.7 -RequireTls $true -RestrictDomainsToIPAddresses $false` |
| Enhanced Filtering ("skip listing") | Judges the real sender's address, not the gateway's | `Set-InboundConnector -Identity "AlgoMail gateway" -EFSkipLastIP $true`. Portal: security.microsoft.com/skiplisting |
| Copy of outgoing mail | The gateway learns whom you write to | A mail contact for the learn address (hidden from the address list), and `New-TransportRule -Name "AlgoMail: copy of outgoing mail" -FromScope InOrganization -SentToScope NotInOrganization -BlindCopyTo <learn address>` |

Remove older mail flow rules that set the spam confidence level to -1 for mail from a gateway: they switch off what Enhanced
Filtering makes possible.

Check that copies arrive: send a mail to an outside address; it appears in the portal under **Correspondents** within a minute.

> If your outbound spam policy limits automatic external forwarding, or a data loss rule blocks the copies, exempt the learn
> address. Journaling (Purview, Data lifecycle management, Exchange, Journal rules) to the learn address works as well: the
> gateway understands journal reports.

## 2. Change the MX record

`contoso.com. MX 10 gateway.contoso.com.`, and remove the Microsoft one. The Microsoft 365 admin center will then report the domain's MX
record as wrong. That is expected. SPF stays `v=spf1 include:spf.protection.outlook.com -all`, because outgoing mail still leaves from
Microsoft. DKIM, DMARC and autodiscover stay too.

## 3. Lock it: refuse mail that skips the gateway

`contoso-com.mail.protection.outlook.com` stays reachable for everyone, and spammers know such names. After a day, when old MX records
have expired from caches:

```powershell
./scripts/Set-AlgoMailConnector.ps1 -Stage Lock -GatewayIP 203.0.113.7 -GatewayHost gateway.contoso.com -WhatIf
```

In short: `Set-InboundConnector -Identity "AlgoMail gateway" -RestrictDomainsToIPAddresses $true`. With `SenderDomains *`, Exchange Online
then refuses internet mail from any other address with `5.7.51 TenantInboundAttribution`.

**What else sends directly to your tenant?** Mail between your own tenant's users is not affected. Look for:

- Printers, applications and marketing services that send to your users through the Microsoft host. Point them at the gateway
  and allow them there, or give them a connector of their own.
- Other domains of the tenant. The connector covers **all** of them, so protect them all with the gateway first, or restrict only some:
  `-SenderDomains` means the sender's domain and does not help here. The script warns about domains whose MX is elsewhere.
- Hybrid deployments: keep the existing **OnPremises** connector for your own Exchange servers. The restriction exists only on
  Partner connectors.
- More than one gateway: list every address, `-GatewayIP 203.0.113.7,203.0.113.8`.

**By certificate instead of address.** Microsoft prefers this. Put a certificate and key for `gateway.contoso.com` into
`secrets/relay_client.crt` (full chain) and `secrets/relay_client.key`, run `sudo ./install.sh`, and use
`-Stage Lock … -CertificateName gateway.contoso.com`. The certificate must come from a public authority and be valid for client authentication; free
certificates from Let's Encrypt may not be any more. Renewal is yours to arrange, and mail queues if it expires.

**Direct Send.** Microsoft also has an organization setting against unauthenticated mail that claims to come from your own domains:
`Set-OrganizationConfig -RejectDirectSend $true`. It is a useful addition, not a replacement for the connector.

## 4. Test the lock

From any machine outside, not the gateway, with port 25 open:

```bash
swaks --server contoso-com.mail.protection.outlook.com --from test@example.org --to you@contoso.com --tls
```

Expected: `550 5.7.51 … TenantInboundAttribution`. If the message is accepted, see
[TROUBLESHOOTING.md](TROUBLESHOOTING.md#mail-that-bypasses-the-gateway). Then send one through the front door and check that it arrives, and
that **Test now** on the domain's page is still green.

To undo: `-Stage Unlock`.

## How this was checked

The commands follow Microsoft's documentation as of December 2026. The script has not been run against a live tenant by its authors:
use `-WhatIf` first, and keep `-Stage Unlock` at hand.
