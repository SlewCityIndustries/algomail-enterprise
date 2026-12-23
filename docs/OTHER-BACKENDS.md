# Exchange Server, Postfix and other backends

The backend can be any host that takes SMTP for your domain. In the portal: host, port, TLS, and a user name and password if it wants
them. Several hosts are tried in order. It must not be reachable by strangers, or they skip the gateway.

**The gateway reaches it over a private network?** Use its private name or address. TLS "Required, any certificate" suits a
self-signed certificate on a network you trust; "with a valid certificate" is right everywhere else.

**Lock it.** Allow port 25 to the backend only from the gateway, in the firewall:

```bash
nft add rule inet filter input tcp dport 25 ip saddr != 203.0.113.7 drop
```

**Recipients.** "Ask the backend" needs a server that refuses unknown recipients at `RCPT TO`. If yours accepts all and bounces later, choose
"Only those under Mailboxes" and import the addresses.

## Exchange Server

- Lock: `Set-ReceiveConnector "SERVER\Default Frontend SERVER" -RemoteIPRanges 203.0.113.7,10.0.0.0/8`. Keep your internal servers and
  the other members of the organization in the list.
- Unknown recipients: `Set-RecipientFilterConfig -Enabled $true -RecipientValidationEnabled $true` (needs the anti-spam agents), or use
  "Only those under Mailboxes".
- Copies of outgoing mail: a mail contact for the learn address, then
  `New-TransportRule -Name "AlgoMail copies" -FromScope InOrganization -SentToScope NotInOrganization -BlindCopyTo <learn address>`.
- Hybrid with Exchange Online: the domain's backend is where the MX pointed before. Lock Exchange Online as well
  ([MICROSOFT365.md](MICROSOFT365.md)).

## Postfix

```
# main.cf of the backend: only the gateway may use port 25 without signing in
smtpd_client_restrictions = permit_mynetworks, permit_sasl_authenticated, check_client_access cidr:/etc/postfix/gateway.cidr, reject
# gateway.cidr
203.0.113.7/32  OK

# Copies of outgoing mail (sender_bcc_maps also copies internal mail; the gateway ignores recipients at your own domains)
sender_bcc_maps = regexp:/etc/postfix/learn
# learn
/@contoso\.com$/  learn+0123…@gateway.contoso.com
```

## A backend that cannot send copies

Report recipients by API from a log or a script; see "Correspondents" in [API.md](API.md).
