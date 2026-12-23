# Outlook add-in

With the add-in, users whitelist and blacklist senders, release held mail and see their postage inside Outlook. They sign in with their
Microsoft account. The add-in is a project of its own (AlgoMail for Outlook); this page is about the gateway's side.

## 1. Switch it on

Create the app registration in Microsoft Entra ID as the add-in's README describes. Then in `.env`:

```
ENTRA_TENANT_ID=<Directory (tenant) ID>
ENTRA_CLIENT_ID=<Application (client) ID>
ADDIN_ORIGINS=https://outlook.contoso.com
```

and run `sudo ./install.sh`. `ADDIN_ORIGINS` is where the add-in's files are served, exactly as the browser sees it: with `https://`, without a path.
For testing, `https://localhost:3000` can be added, separated by a space; remove it afterwards. If a value is wrong or missing, the `api`
container does not start and says why: `sudo ./install.sh logs api`.

The containers must reach `login.microsoftonline.com` over HTTPS, for the keys that Microsoft signs with. No secret is needed.

## 2. Link users to mailboxes

A Microsoft token says who somebody is, but not reliably which mail address is theirs: sign-in names can differ from addresses, change, and be
given to somebody else. So the gateway links each mailbox to the user's **object ID**, which never changes. Exchange knows both.

Make an API token with the role "admin" in the portal under **Access**, then in PowerShell:

```powershell
Connect-ExchangeOnline
$token = Read-Host 'API token'
$links = @(Get-EXOMailbox -ResultSize Unlimited -RecipientTypeDetails UserMailbox -Properties ExternalDirectoryObjectId |
  Where-Object ExternalDirectoryObjectId | ForEach-Object { @{ address = $_.PrimarySmtpAddress; oid = $_.ExternalDirectoryObjectId } })
for ($i = 0; $i -lt $links.Count; $i += 5000) {
  $part = @($links[$i..([Math]::Min($i + 4999, $links.Count - 1))])
  Invoke-RestMethod https://mail.contoso.com/api/admin/mailboxes/entra -Method Post -ContentType application/json `
    -Headers @{ Authorization = "Bearer $token" } -Body (@{ links = $part } | ConvertTo-Json -Depth 3)
}
```

`refused` in the answer lists addresses at domains that the gateway does not protect. Run it again for new employees and changed addresses, for
example every night: whoever moved gets the new link instead of the old one. The script has not been run against a live tenant by its authors.

For a single user: portal, **Mailboxes**, **Edit**, "Microsoft user (object ID)". The object ID is on the user's page in the Entra admin center.

**Without the import:** `ENTRA_AUTO_LINK=on` links a user at their first sign-in to the mailbox that is named like their sign-in name. Use it only if
sign-in name and primary mail address are the same for **every** user. If Alice signs in as `asmith@contoso.com`, but that is Adam Smith's mail
address, Alice would get Adam's lists and held mail. A mailbox that is already linked is never taken over this way.

**Aliases:** the gateway keeps lists and held mail for each address. The add-in shows those of the linked address only.

## What the gateway checks

| | |
|---|---|
| Token | Signature with Microsoft's current keys (RS256 only), your tenant, issued for and to this app, `access_as_user`, not expired |
| Refused | Guests, programs without a user, tokens for Microsoft Graph, ID tokens |
| Mailbox | Only through the object ID. Nothing in the request can choose another one |
| Reach | The token works for the routes below. It opens neither the portal nor the administration |
| Other origins | Only `ADDIN_ORIGINS`, and only for these routes. No cookies |
| Limits | 120 requests a minute for each user |

Changes are in the audit log under the user's address. Someone who is blocked in Entra ID gets no new token; the last one stays valid until it
expires, usually after 60 to 90 minutes. To cut them off at once, clear the object ID in the
portal. With `ENTRA_AUTO_LINK=on` the link would come back at their next request; switch the mailbox off instead, which also refuses its mail.

## Routes

| | |
|---|---|
| `GET /api/me/lists` | `{"whitelist": […], "blacklist": […]}` with `value`, `type`, `note`, `addedAt`. With a portal cookie instead of a token, this path answers in the portal's format |
| `POST /api/me/whitelist`, `/blacklist` | `{"value"}`: an address or a domain. Moves it from the other list. Whitelisting releases held mail that matches and is verified |
| `DELETE /api/me/whitelist?value=…`, `/blacklist?value=…` | `204` |
| `GET /api/me/held?cursor=…` | 50 at a time, with `paymentStatus` and `nextCursor` |
| `POST /api/me/held/{id}/release` | `403` if the domain does not let users release |
| `GET, PUT /api/me/settings` | Postage. `PUT` answers `403` if the domain does not let users set it |

## When it does not work

| The add-in says | Look at |
|---|---|
| "cannot be reached" | `ADDIN_ORIGINS` is not exactly the add-in's address, or `VITE_API_BASE_URL` in the add-in is wrong |
| "did not accept your sign-in" | `sudo ./install.sh logs api` names the reason. `unexpected "iss" claim value`: `requestedAccessTokenVersion` in the app registration is not `2` |
| "not linked to a mailbox" | Step 2. The log has the user's object ID |
| "Microsoft sign-in cannot be checked" | The server cannot reach `login.microsoftonline.com` |
