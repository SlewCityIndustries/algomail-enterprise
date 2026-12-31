# Operations

## People

- **Administrators** sign in with a password and, switched on under **Access**, a code from an authenticator app. Role "viewer" sees
  everything and changes nothing. Single sign-on (SAML, OpenID Connect) is not included.
- **Users** need no account. They enter their work address at the portal's start page and get a link in their own mailbox. They see their
  held mail, manage their own lists, and, if you allow it, accept mail and set their own postage.
- Administrators see who wrote to whom and why, not the text. The recipient sees the text.

Locked out? `sudo ./install.sh create-admin you@contoso.com` prints a new password link and removes the second factor.

## Postage

Per domain, an amount in USDC, in ALGO, or both; the sender picks. There are no exchange rates: an ALGO amount stays as you set
it. A mailbox can have its own amount, or none (for sales@ or support@). A price change applies to new payment pages, never to
somebody who was already shown a price. Income is under **Payments**, with a CSV export.

## Who gets a payment link

Only verified senders, and never mailing lists, robots, bounces, no-reply addresses or other payment links; at most 5 a day for one sender
and 500 an hour in total (Settings). Otherwise the gateway would send mail to people whose address was forged. Such mail
is still held, and the user finds it in the portal and the daily summary.

## Senders who should not have to pay

Under **Domains, your domain, Postage**, set a **contact** such as security@contoso.com. Each payment request then says: "If you believe you received
this request in error, please contact security@contoso.com and request to be added to the whitelist." Mail to that address is never held
for payment. It must be an existing mailbox at a protected domain; several domains can share one. Without a contact the sentence is left out.

Whoever reads that mailbox decides, and an administrator adds the sender under **Lists**. That also delivers what the sender already has waiting.
Block entries, the spam score and DMARC "reject" still apply to the contact address, because forged requests are what it would attract. Compare
the sender's address with the held email before you allow it. Mail that was already held for the contact address when you set it stays held.

## Monitor mode

A new domain starts in it, and stays in it until you choose **Start enforcing**. The gateway stands in front of your mail server and collects
who writes to you, but adds no refusals: spam, forged and blocked mail goes to your server too, marked with what would have happened. No payment
links, no rate limits, no DNS block lists, no checks of the sending server's greeting. Your own server's spam filter still does its work.

What is still refused, as your mail server would do itself: mail to addresses that it does not have (see "Which recipients exist"), mail over the size limit
(`MAX_MESSAGE_BYTES`, 36 MB; raise it if your server takes more), broken SMTP, and mail that comes back to the gateway in a loop. If
your server is down, mail waits in the gateway.

When you are ready: [choose whom to allow](LISTS.md#choosing-from-the-mail-you-received), then start enforcing. You can go back at any time.

## Monitoring

- `scripts/monitor-check.sh` for cron or an agent: exit code 2 when mail waits too long or the worker is silent.
- Prometheus: `http://127.0.0.1:9109/metrics` on the server. `examples/prometheus-alerts.yml` has rules. `/healthz` checks the database.
- Alert webhook (Settings): a message when something starts to be wrong and when it is over. Also shown on the Overview page.
- Every decision is one JSON line in `sudo ./install.sh logs gateway`, without contents. Docker keeps 200 MB per container.
  For a central log, set another logging driver in `docker-compose.yml`.

## Backup

`sudo scripts/backup.sh [folder] [days to keep]` writes database, `.env` and `secrets/` into one archive. It contains private mail and
keys, so store it encrypted and on another machine. Every night:

```
15 2 * * * root /opt/algomail-enterprise/scripts/backup.sh /var/backups/algomail 14
```

`sudo scripts/restore.sh <archive>` restores it. On a new server, run `install.sh` afterwards. **Losing `secrets/app_secret`** makes stored
backend passwords, second factors and payment links unreadable; losing `secrets/dkim.pem` means a new DNS record and a new ARC trust.

## Updates

`git pull && sudo ./install.sh` builds new images, applies database migrations and restarts. Port 25 is closed for some seconds; sending
servers try again. Take a backup first.

## Storage

Relayed mail is kept 7 days, refused mail 7 days, held mail as long as the domain says (default 14 days), records without content a year. Mail that the
backend has not taken is kept for 90 days. Change this under Settings.

## Turning it off

Set the domain to monitoring: everything is delivered at once. To leave: unlock the backend, point the MX record back, wait a day
until **Waiting for the backend** is 0, then `sudo docker compose down`.
