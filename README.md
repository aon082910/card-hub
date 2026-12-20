# Card-Hub

A self-hosted collection manager for sports and trading cards (Pokemon, Magic, Yu-Gi-Oh and more). It runs on a local SQLite database with no cloud account, and every user who signs up gets their own private collection.

What it's good at:

- **Scan cards with a camera.** Use a webcam or your phone, with OCR to pull out the card text and match it against the live card databases.
- **Track what you own and want.** Statuses, grading details, set checklists and a want list.
- **Share on your terms.** Make read-only links for a card, your want list, or your whole collection.

Image: [allornothing/card-hub](https://hub.docker.com/r/allornothing/card-hub) · Source: [aon082910/card-hub](https://github.com/aon082910/card-hub)

## Install

**Unraid:** Add `https://github.com/aon082910/AoN-Unraid-Apps` under Apps → Settings → Template Repositories, then search for Card-Hub. Or import `unraid/card-hub.xml` through Docker → Add Container → Template.

**Docker Compose:** run `docker compose up -d --build`.

| Setting | Default | What it's for |
|---|---|---|
| Port | `8080` | Web UI |
| `/data` | `/mnt/user/appdata/card-hub` | Database and card images |
| `AUTH_USERNAME` | `aon0829` | Name of the first account on a new install. Ignored once accounts exist. |
| `TRUSTED_PROXIES` | empty | Reverse proxies whose forwarding headers Card-Hub believes (IPs or CIDRs, comma separated). See below. |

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

It clears that account's password and signs it out everywhere. Without a username it resets the first admin.

## Accounts

Self-registration is off by default. An admin can turn it on under Settings → Users, or add accounts there with a temporary password that the person changes at first sign-in. New passwords need at least 12 characters.

## Reverse proxies and Cloudflare tunnels

Leave `TRUSTED_PROXIES` empty unless a proxy sits in front of Card-Hub and you want the real client address in the log and the rate limit. With it empty, Card-Hub ignores `X-Forwarded-For`, `Cf-Connecting-IP` and similar headers, and any request that carries them counts as not local. That matters because cloudflared on the same host connects from `127.0.0.1` or the Docker bridge (`172.17.x.x`), which would otherwise look like your own network.

If you set it, list only the proxy's own address as Card-Hub sees it. To find it, sign in once through the proxy and read the `client=` address on the `sign-in ok` line in Card-Hub's log. Card-Hub then reads the client from `X-Forwarded-For` and uses `X-Forwarded-Proto: https` for the cookie's Secure flag. Behind Cloudflare Access you can leave it empty: Access already guards the web UI.

The proxy must keep the public `Host` header (cloudflared does by default: do not set an "HTTP Host Header" override), or be listed in `TRUSTED_PROXIES` and send `X-Forwarded-Host`. Otherwise every change made in the browser, sign-in included, fails with 403.

Personal API tokens (Settings → Personal API Token) work as before on `/api/v1`. A new token is shown once when you make it; copy it then. Tokens made before this version keep working.

## Good to know

Phone browsers only allow the live camera over HTTPS. Put Card-Hub behind a reverse proxy with a certificate, or use the Upload File button on a card instead. More notes are in `UNRAID.md`.

## Help

[Open an issue](https://github.com/aon082910/card-hub/issues).
