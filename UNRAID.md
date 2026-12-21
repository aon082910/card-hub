# Card-Hub on Unraid

Self-hosted trading card / sports card collection manager, modeled after
[Ludex](https://www.ludex.com/).

## Setup

1. **Apps** tab -> search "Card-Hub" -> Install (or add the template manually
   -- see the [AoN-Unraid-Apps](https://github.com/aon082910/AoN-Unraid-Apps)
   repo README).
2. Set the **App Data** path (default `/mnt/user/appdata/card-hub`) -- this
   holds the SQLite database and every scanned card image. Back this up like
   you would any other app's config.
3. Leave **Username** at `aon0829` (or pick your own) and **Trusted Proxies**
   empty unless a reverse proxy sits in front of Card-Hub (see below).
4. Start the container. Open **Docker -> Card-Hub -> Logs** and find the line
   `first login setup code XXXX-XXXX-XXXX-XXXX`.
5. Open the WebUI from your local network. On "Set a password", enter the
   username, the setup code and a new password (at least 12 characters).
   The code works once and is never shown in the web page.

No account ships with a password, and self-registration is off until an admin
turns it on under **Settings -> Users**.

**Forgot a password?** In the Unraid terminal run
`docker exec Card-Hub node src/cli.js reset-password <username>`, then use the
new setup code from the container log within a minute. It also turns that
account's second step off and removes its single sign-on link.

**Second step and single sign-on:** each account can turn on a second step with
an authenticator app under **Settings -> Second Step**. Single sign-on
(OpenID Connect, for example Authelia) is off until the four advanced
"Single sign-on" settings are filled in; see the README for the provider side.

**Upgrading from 2.2.0 or older:** accounts are kept and move to stronger
password hashing at their next sign-in. An account still on the old default
password `admin` is cleared at start and must be claimed with a setup code.
Everyone signs in once more. The **Session Secret** setting is no longer used.

## Reverse proxy or Cloudflare tunnel

Card-Hub believes forwarding headers (`X-Forwarded-For`, `Cf-Connecting-IP`,
...) only from the addresses in **Trusted Proxies** (`TRUSTED_PROXIES`, empty by
default). cloudflared on the Unraid host connects from `127.0.0.1` or
`172.17.x.x`; with the list empty, such requests never count as local, so the
setup code cannot be used through the tunnel. **Set it when the tunnel or a
proxy is in front of Card-Hub:** since AoN Sign-In 2.1.0 (S-RATE-4), 50 failed
sign-ins from one address in 15 minutes block that address for every user, and
without the setting every visitor has the proxy's address. Set it to the proxy's
own address: sign in once through the proxy and
copy the `client=` address from the `sign-in ok` line in the container log.

The proxy must pass the public host name in the `Host` header (cloudflared does
by default; do not set an "HTTP Host Header" override). Otherwise every change
in the browser, sign-in included, fails with 403.

Permissions: set `PUID`/`PGID` (default 99/100) if needed. The container drops root at start
and chowns the App Data folder to that user on first start.

## Camera & barcode scanning over HTTPS

Browsers only allow camera access in a secure context (`https://` or
`http://localhost`). Plain `http://<unraid-ip>:8080` works for the camera in
some desktop browsers but will likely be blocked on your phone. For reliable
phone scanning, put Card-Hub behind a reverse proxy with a certificate (Nginx
Proxy Manager, SWAG, or Unraid's built-in reverse proxy all work fine with a
self-signed cert for LAN-only use) -- or just use the **Upload File** button
instead of the live camera, which works everywhere with no HTTPS needed.

## API keys (all optional)

Card-Hub works fully out of the box -- Pokemon (TCGdex), Yu-Gi-Oh (YGOPRODeck),
and Magic: The Gathering (Scryfall) card lookup and live pricing are free and
keyless. From **Settings -> API Keys** (admin only) you can optionally add:

- **PokéWallet** -- an alternative Pokemon pricing source, needs a free API
  key from pokewallet.io.
- **eBay** -- marketplace OAuth connection, needs your own developer app from
  developer.ebay.com. Implemented per eBay's published docs but untested
  against a live app.
- **TCGplayer (direct)** -- an alternative pricing source; the connection
  setting exists but live lookup isn't implemented yet.

## Notes

- All data lives under the App Data path -- deleting the container and
  reinstalling with the same App Data path keeps your collection intact.
- The daily portfolio-value snapshot (Settings -> Automated Portfolio
  Snapshots) uses the container's clock for its "hour of day" setting; set
  Unraid's timezone as usual if you want it to land at a specific local time.
