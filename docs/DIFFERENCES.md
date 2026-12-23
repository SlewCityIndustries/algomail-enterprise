# Differences from the personal AlgoMail

| | AlgoMail (personal) | AlgoMail Enterprise |
|---|---|---|
| Purpose | A complete mail server for one domain | A gateway in front of an existing mail system |
| Mailboxes, IMAP, webmail, mobile app | Yes (Dovecot, Roundcube) | No. They stay in Microsoft 365, Google or Exchange |
| Outgoing mail | Sends for its users | Not involved; learns from a copy |
| Domains | One | Many, each with its own backend, postage and payment address |
| Where decisions happen | After Postfix accepted the mail | Before: spam is refused during SMTP, and accepted mail is already in the database |
| Delivery | Into its own mailboxes | SMTP to the smart host, with TLS checks, retries and fail-over |
| Lists | One whitelist, global or per user | Allow and block, on three levels, with patterns, locks and documented precedence |
| Free answers | Knows its own outgoing mail | Copies or journal reports of outgoing mail, or the API |
| Sender proof for the next hop | Not needed | ARC seal; the original DKIM signature is kept |
| Postage | US dollars, converted at a market rate | Fixed amounts in USDC and/or ALGO; no price service needed |
| Service fee | 0.1 ALGO, paid by the sender | The same |
| Rollout | Works at once | Monitor mode first, then enforcing, for each domain |
| Users | Passwords on the server | Sign in with a link sent to their own mailbox, or with Microsoft Entra ID in the Outlook add-in |
| Administrators | Users with a role | Separate accounts, second factor, viewer role, API tokens, append-only audit log |
| Bypass protection | Not needed | Backend lockdown guides and a PowerShell script |
| Database | Bundled | Bundled or your own; several workers and gateways can share it |

The two can write to each other: a payment link from one is never asked for postage by the other.
