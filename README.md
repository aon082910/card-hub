# Card-Hub

A self-hosted collection manager for sports and trading cards (Pokemon, Magic, Yu-Gi-Oh and more). It runs on a local SQLite database with no cloud account, and every user who signs up gets their own private collection.

What it's good at:

- **Scan cards with a camera.** Use a webcam or your phone, with OCR to pull out the card text and match it against the live card databases.
- **Track what you own and want.** Statuses, grading details, set checklists and a want list.
- **Share on your terms.** Make read-only links for a card, your want list, or your whole collection.

Image: [allornothing/card-hub](https://hub.docker.com/r/allornothing/card-hub) · Source: [AllorNothingHQ/card-hub](https://github.com/AllorNothingHQ/card-hub)

## Install

**Unraid:** Add `https://github.com/aon082910/AoN-Unraid-Apps` under Apps → Settings → Template Repositories, then search for Card-Hub. Or import `unraid/card-hub.xml` through Docker → Add Container → Template.

**Docker Compose:** run `docker compose up -d --build`.

| Setting | Default | What it's for |
|---|---|---|
| Port | `8080` | Web UI |
| `/data` | `/mnt/user/appdata/card-hub` | Database and card images |
| `AUTH_USERNAME` | `aon0829` | Name of the first account on a new install. Ignored once accounts exist. |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose forwarding headers Card-Hub believes (IPs or CIDRs, comma separated). **Set it when a tunnel or proxy sits in front of Card-Hub.** See below. |
| `CORS_ORIGINS` | empty | Other sites (full origins, comma separated) that may write to Card-Hub with the session cookie. Same-origin only while empty. The old name `CORS_ORIGIN` is still read when this one is empty. |
| `CARDHUB_KEY_FILE` | `/data/totp.key` | Key that seals authenticator secrets (second step). Made at the first start. See "Second step". |
| `OIDC_ISSUER` | empty | Single sign-on provider, for example `https://authelia.aonserver.com`. Single sign-on is off until this, `OIDC_CLIENT_ID` and `OIDC_REDIRECT_URL` are set. |
| `OIDC_CLIENT_ID` | empty | Card-Hub's client ID at the provider. |
| `OIDC_CLIENT_SECRET` | empty | Card-Hub's client secret at the provider. Set it yourself; never put it in a template default. |
| `OIDC_REDIRECT_URL` | empty | Full callback address registered at the provider: `https://<card-hub address>/api/auth/oidc/callback`. |
| `OIDC_PROVIDER_2FA` | off | Turn on (`1`) only when Card-Hub's client at the provider requires the provider's second factor (Authelia: `authorization_policy: two_factor`). Then the admin's single sign-on skips Card-Hub's own second step. |

`SESSION_SECRET` is no longer used: sessions are random tokens stored hashed in the database. You can remove it.

## First login

No account ships with a password. On a new install the first account is `AUTH_USERNAME` (`aon0829` unless you set it), an admin with no password yet.

1. Start the container and open its log (Unraid: Docker → Card-Hub → Logs; Compose: `docker compose logs card-hub`). It shows `first login setup code XXXX-XXXX-XXXX-XXXX`.
2. Open Card-Hub from your local network (not through a tunnel or the internet: setup is refused there). On a new install the sign-in page opens on "Set a password"; otherwise use the "Set a password with a setup code" link under the sign-in form.
3. Enter the username, the setup code and a new password (at least 12 characters) twice.

The code works once. A too-short password or a typo in the repeat keeps the code valid. After 5 wrong codes Card-Hub prints a new one. A restart also prints a new one.

**Upgrading from 2.2.0 or older:** your accounts and passwords stay. Passwords move to argon2id the next time each person signs in. An account that still has the old default password `admin` is cleared at start: claim it with the setup code from the log, as above. Everyone signs in once more after the update.

**Forgot a password?** Run this on the server, then use the new setup code from the log:

```
docker exec card-hub node src/cli.js reset-password <username>
```

It clears that account's password and signs it out everywhere. It also turns that account's second step off and removes its single sign-on link, so the setup code is the one way back in. Without a username it resets the first admin. Single sign-on accounts have no password here and are refused.

## Accounts

Self-registration is off by default. An admin can turn it on under Settings → Users, or add accounts there with a temporary password that the person changes at first sign-in. New passwords need at least 12 characters.

## Second step (authenticator app)

Each account with a password can turn on a second step under Settings → Second Step: scan the QR code with any authenticator app (2FAS, Aegis, Google Authenticator, 1Password, ...), enter its code, and save the 10 backup codes shown once. From then on the sign-in asks for a 6-digit code after the password; a backup code works in its place, once each. Turning it off, or making a new set of backup codes, needs the password and a code. An admin can turn it off for another account (Settings → Users), for example after a lost phone.

The authenticator secrets are sealed (AES-256-GCM) with a key in its own file, `CARDHUB_KEY_FILE` (default `/data/totp.key`, made at the first start, readable only by Card-Hub). It is outside the database, so a copy of the database alone cannot open them, but it sits on the same volume by default: back up the data folder as a whole. If the key file is lost, sign in with a backup code, turn the second step off and on again, or use `reset-password`.

A right password with a wrong code still counts toward the rate limit (10 failed tries per address and username per 15 minutes); only a right code clears it.

## Single sign-on (optional, off by default)

Card-Hub can let people sign in through an OpenID Connect provider such as Authelia. It stays off, with no button, until `OIDC_ISSUER`, `OIDC_CLIENT_ID` and `OIDC_REDIRECT_URL` are set. Each app is its own client at the provider. For Authelia, add a client under `identity_providers.oidc.clients` with its own `client_id`, a secret you choose, `redirect_uris: [https://<card-hub address>/api/auth/oidc/callback]`, `scopes: [openid, profile, email]`, `token_endpoint_auth_method: client_secret_post` and `authorization_policy: two_factor`; then set the four settings above on Card-Hub. Keep the provider's own address out of Cloudflare Access: Card-Hub reads its discovery document and posts to its token endpoint itself, following no redirects.

Who can sign in that way:

- **Members:** an admin adds the account under Settings → Users with "Signs in with single sign-on" and the person's user name at the provider. It has no password here and is bound to the provider's account at its first single sign-on. Or turn on "Make a member account at a person's first single sign-on": a new member account then gets the provider's user name, unless an account already has that name.
- **The admin:** single sign-on never matches an admin by name. An admin who signed in with the password links the account by hand under Settings → Second Step: the second step must be on, then the password and a current authenticator code (not a backup code), and one trip to the provider. Removing the link needs the same. After that, "Sign in with single sign-on" still asks for Card-Hub's own code, unless `OIDC_PROVIDER_2FA` is on.

Single sign-on accounts skip Card-Hub's second step: the provider asks for its own.

## Reverse proxies and Cloudflare tunnels

**Set `TRUSTED_PROXIES` when a Cloudflare tunnel or any reverse proxy sits in front of Card-Hub.** Since AoN Sign-In 2.1.0 (S-RATE-4), 50 failed sign-ins from one address in 15 minutes block that address for every username. Behind a proxy that is not listed, every visitor has the proxy's address, so 50 failures by anyone block sign-in for everyone, you included, for up to 15 minutes. Leave it empty only when people reach Card-Hub directly. With it empty, Card-Hub ignores `X-Forwarded-For`, `Cf-Connecting-IP` and similar headers, and any request that carries them counts as not local. That matters because cloudflared on the same host connects from `127.0.0.1` or the Docker bridge (`172.17.x.x`), which would otherwise look like your own network.

If you set it, list only the proxy's own address as Card-Hub sees it. To find it, sign in once through the proxy and read the `client=` address on the `sign-in ok` line in Card-Hub's log. Card-Hub then reads the client from `X-Forwarded-For` and uses `X-Forwarded-Proto: https` for the cookie's Secure flag. Cloudflare Access guarding the web UI does not change this: the failed tries still arrive from the proxy's address.

The proxy must keep the public `Host` header (cloudflared does by default: do not set an "HTTP Host Header" override), or be listed in `TRUSTED_PROXIES` and send `X-Forwarded-Host`. Otherwise every change made in the browser, sign-in included, fails with 403.

Personal API tokens (Settings → Personal API Token) work as before on `/api/v1`. A new token is shown once when you make it; copy it then. Tokens made before this version keep working.

## Good to know

Phone browsers only allow the live camera over HTTPS. Put Card-Hub behind a reverse proxy with a certificate, or use the Upload File button on a card instead. More notes are in `UNRAID.md`.

## Help

[Open an issue](https://github.com/AllorNothingHQ/card-hub/issues).
