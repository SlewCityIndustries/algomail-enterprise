# Security

## What protects what

| Threat | Measure |
|---|---|
| Forged sender profits from a list | Allowing needs SPF, DKIM or DMARC alignment, or a trusted ARC seal |
| Delivery around the gateway | The backend accepts only the gateway: [MICROSOFT365.md](MICROSOFT365.md), [GOOGLE-WORKSPACE.md](GOOGLE-WORKSPACE.md) |
| Open relay | The gateway stores mail only for protected domains and relays each message only to its own domain's backend. No network is trusted on port 25. `install.sh check` tests it |
| Payment links as a spam cannon | Only to verified senders, with limits per sender and per hour. Refusals happen during SMTP, without bounces |
| Address guessing | A server that asks for too many unknown recipients in an hour is told to try again later, for all its mail, except to domains in monitor mode. The user sign-in always gives the same answer |
| Floods from strangers | Hourly limits per sending server and per sender, for mail that no list entry or earlier mail speaks for. Known senders are never delayed by them, and a forged sender counts as a stranger |
| Many large messages at once | Messages over 1 MB take turns, so that together they stay within a fixed amount of memory. One that waits more than 90 seconds gets a `451`, and its server tries again |
| Theft of payments | Only public addresses are stored. Changing one needs an administrator and is in the audit log. **Protect administrator accounts with the second factor**: whoever changes the address gets the postage |
| Paying twice, or releasing twice | [ARCHITECTURE.md](ARCHITECTURE.md#payments-and-exactly-once-release) |
| Hostile content in the portal | Previews are plain text only. Strict Content Security Policy, no third-party scripts |
| Stolen session | `__Host-` cookies, HttpOnly, SameSite=Strict, 12 hours for administrators, plus an origin check on every change |
| Foreign or stolen Microsoft sign-in | Only for the Outlook add-in, off by default. Signature, tenant, audience, app, permission and expiry are checked, and guests refused. A person is known by their permanent object ID, not by name or address. The token opens nothing but the add-in's few routes: [OUTLOOK.md](OUTLOOK.md) |
| Other websites calling the API | Only the add-in's routes answer other origins, only those in `ADDIN_ORIGINS`, and never with cookies |
| Stolen API token | Tokens can be "viewer", expire, and cannot create administrators or other tokens |
| Stolen database | Passwords are argon2id hashes, tokens are SHA-256 hashes, backend passwords and second factors are encrypted with a key outside the database. **Held mail is stored in the clear**: encrypt the disk |
| Taking over a container | No root where possible, read-only file systems, dropped capabilities, a database network without internet. The API does not have the DKIM key |

The learn address is a secret: mail to it makes senders free. Keep it out of tickets and documentation, and make a new one under
Settings if it leaks. A copy only counts for senders at your protected domains, but such a sender can be forged by whoever has the address.

## Sender checks

SPF, DKIM, DMARC and ARC are evaluated for every message, and the result is written into `Authentication-Results`. Incoming headers that
claim to be from this gateway are removed. The message body is not changed, so DKIM signatures survive. The gateway then adds an ARC
seal, which tells the backend what it saw; SPF necessarily fails after a relay.

## Not included

- **Virus scanning.** Executable attachments are refused, contents are not scanned. Your backend's protection (Defender, Gmail) still runs.
- Single sign-on for the portal. The Outlook add-in has it.
- A web application firewall: use your own proxy in front (`--own-proxy`).
- The spam score is a small set of rules, not a trained filter. DNS block lists can be added with `DNSBL_SITES`.

## Known issue in a dependency

`npm audit` reports `domutils` (through mailparser and html-to-text): crafted HTML can use much CPU. The gateway switches that
conversion off and uses its own, so the code is present but not reached.

## Reporting

Report a vulnerability privately to the maintainers of the repository, not in a public issue.
