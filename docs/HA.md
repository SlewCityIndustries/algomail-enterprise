# Not losing mail, and high availability

## One server

SMTP itself is the safety net. If the server is down, sending servers keep the mail and try again, usually for days. Nothing is
acknowledged before PostgreSQL has it on disk, and the queue to your backend survives restarts. So one server with good
backups loses no mail in an outage of some hours; it is only late.

| Failure | What happens |
|---|---|
| `gateway` or database down | Postfix answers 451; senders retry |
| `worker` down | Mail is accepted and held; relaying and payments continue where they stopped |
| Backend down or misconfigured | Accepted mail waits and is retried for 5 days, then marked "refused" but kept; an administrator can send it again |
| Algorand node or indexer down | Payments confirm on chain and are booked when it answers again |
| Server lost | Restore the last backup. Mail accepted since then and not yet relayed is gone; use a replicated database to avoid this |

## Your own PostgreSQL

Version 15 or newer, for example a managed service with replication and point-in-time recovery. Create a database and a user that owns it, then:

```bash
sudo ./install.sh configure --external-db --gateway-host … --portal-host … --email …
# .env:  DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_SSL=on        secrets/db_password: the password
sudo ./install.sh
```

`DB_SSL=on` checks the server's certificate against public authorities. Held mail is stored in the database: 1000 held mails of 200 KB are 200 MB.

## Two or more gateways

Install the same version on each server with the **same** `secrets/` folder, the same `.env` (own `PUBLIC_IP`) and the same external database.

- MX: `10 gw1.contoso.com`, `10 gw2.contoso.com`. `GATEWAY_HOST` is **one** name for all, because it is in the notices, the DKIM
  signature, the ARC seal and the learn address. Give that name an A record for every server, or use a load balancer that passes port 25 through
  with the PROXY protocol switched off and the client's address preserved; SPF needs that address.
- Workers share the work through row locks. Jobs that must run once (payments, summaries, alerts) take a database lock.
- Give the backend's connector every gateway address.
- Certificates: only one server can answer Let's Encrypt's check for a shared name. Get the certificate elsewhere and distribute
  it (`CERT_SOURCE`, `CERT_FILE`, `KEY_FILE`), or use DNS validation.
- Rate limits are counted per server.
- Statistics are added up in each process and written once a second, so messages on different servers do not wait for each other.
  A crash loses the last second of statistics, never mail.

More relay throughput on one server: `sudo docker compose up -d --scale worker=3`.

This layout follows from the design, and parallel workers are covered by the tests, but it has not been run on several machines by the authors.
