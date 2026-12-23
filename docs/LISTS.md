# Lists and precedence

## Entries

| You type | It covers |
|---|---|
| `alice@example.com` | This address |
| `example.com` or `*@example.com` | All addresses at exactly this domain |
| `example.com` with "covers its subdomains", or `*.example.com` | example.com, mail.example.com, a.b.example.com |
| `billing-*@example.com` | A pattern: `*` is any text, `?` is one character |
| `*@*.example.com` | A pattern: subdomains only, not example.com itself |
| `*.xyz` | All domains that end in .xyz |

A pattern needs some fixed text; `*` alone is refused. An entry **allows** or **blocks**, and belongs to the organization, one
domain, or one mailbox. `bob+news@…` follows the rules of `bob@…`.

## Which entry wins

Compared in this order; the first difference decides.

1. **Locked** entries, which only administrators can make, before all others.
2. **Level**: user, then domain, then organization. So a user can allow somebody the domain blocks, unless that entry is locked.
3. **Exactness**: address, then pattern, then domain. Among domains, the closest: `eu.example.com` before `example.com`.
4. **Block** before allow.

An allow entry only counts for a sender proven by SPF, DKIM, DMARC or a trusted ARC seal. If the proof is missing, it is
skipped and the next one is looked at. For an old system that cannot sign, tick "Accept without proof". Block entries need no
proof, and also look at the envelope sender.

| Organization | Domain | User | Mail from alice@example.com |
|---|---|---|---|
| allow example.com | | | accepted |
| allow example.com | block example.com | | refused |
| | block example.com | allow alice@example.com | accepted for this user, refused for others |
| block example.com, **locked** | | allow alice@example.com | refused |
| allow alice@example.com, block example.com | | | accepted (the address is more exact) |

**Lists, Which rule applies?** in the portal answers this for any sender and recipient.

## Lists and everything else

Entries come before the gateway's own rules. In particular a block entry stops answers and correspondents, and an allow entry
lets mail in whatever its spam score. The full order is in the [README](../README.md#how-it-works).

## Correspondents

People your company wrote to are allowed without an entry. Per domain you choose whether they may then write to everyone at the
domain (default) or only to the person who wrote. Entries that you make have priority over this. See them, import them or remove
them under **Correspondents**.

## Import

One entry per line, a note after a comma, `#` for comments: see `examples/allowlist.csv`. By API:

```bash
curl -sX POST https://mail.contoso.com/api/admin/lists/import -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "$(jq -n --rawfile text examples/allowlist.csv '{action: "allow", text: $text}')"
```

Allowing a sender also accepts what they already have waiting.
