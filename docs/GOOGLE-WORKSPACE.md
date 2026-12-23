# Google Workspace

**The backend host** in the portal is `smtp.google.com` (or your existing `aspmx.l.google.com`, `alt1.aspmx.l.google.com`), port 25, TLS
"Required, with a valid certificate". All settings below are in the Admin console, Apps, Google Workspace, Gmail. Changes can take up to
24 hours.

## 1. Before the MX change

**Tell Gmail about the gateway:** Spam, Phishing and Malware, **Inbound gateway**, enable, and:

- Gateway IPs: `203.0.113.7`
- **Automatically detect external IP**: on. Gmail then judges the real sender's address.
- **Require TLS for connections from the email gateways listed above**: on.
- **Reject all mail not from gateway IPs**: leave **off** for now.

**Copies of outgoing mail:** Routing, Configure, "AlgoMail copies". Messages to affect: **Outbound**. Then "Modify message", "Also deliver to",
Add more recipients, and enter the learn address from the portal. Send a mail to an outside address and check that it appears
under **Correspondents** within a minute. Google documents this option mainly for inbound mail; if your edition does not offer it for outbound, import
addresses from the email log search instead ([API.md](API.md)).

## 2. Change the MX record

`contoso.com. MX 1 gateway.contoso.com.`, and remove the Google ones. SPF (`v=spf1 include:_spf.google.com ~all`), DKIM and DMARC stay.

## 3. Lock it, a day later

In the same Inbound gateway setting, switch **Reject all mail not from gateway IPs** on. Mail inside your organization is not affected.
Everything else that delivers straight to Google must go through the gateway from now on. Protect every domain of the account first.

Note that Gmail does not apply the sender's DMARC policy to mail from an inbound gateway. This gateway does so before (Settings, Filtering).

## 4. Test the lock

From a machine that is not the gateway:

```bash
swaks --server smtp.google.com --from test@example.org --to you@contoso.com --tls
```

It must be refused. Then send a mail through the front door and check that it arrives.

These steps follow Google's documentation as of December 2026 and were not tried in a live account by the authors.
