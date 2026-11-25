# Card-Hub

A self-hosted collection manager for sports and trading cards (Pokemon, Magic, Yu-Gi-Oh and more). It runs on a local SQLite database with no cloud account, and every user who signs up gets their own private collection.

What it's good at:

- **Scan cards with a camera.** Use a webcam or your phone, with OCR to pull out the card text and match it against the live card databases.
- **Track what you own and want.** Statuses, grading details, set checklists and a want list.
- **Share on your terms.** Make read-only links for a card, your want list, or your whole collection.

Image: [allornothing/card-hub](https://hub.docker.com/r/allornothing/card-hub) · Source: [aon082910/card-hub](https://github.com/aon082910/card-hub)

## Install

**Unraid:** Add `https://github.com/aon082910/AoN-Unraid-Apps` under Apps → Settings → Template Repositories, then search for Card-Hub. Or import `unraid/card-hub.xml` through Docker → Add Container → Template.

**Docker Compose:** set a random `SESSION_SECRET` in `docker-compose.yml`, then run `docker compose up -d --build`.

| Setting | Default | What it's for |
|---|---|---|
| Port | `8080` | Web UI |
| `/data` | `/mnt/user/appdata/card-hub` | Database and card images |
| `SESSION_SECRET` | generated, kept in /data | Signs login sessions; set your own (16+ chars) to override |

## First login

Sign in as `admin` with password `admin`, then change it under Settings → Your Account.

## Good to know

Phone browsers only allow the live camera over HTTPS. Put Card-Hub behind a reverse proxy with a certificate, or use the Upload File button on a card instead. More notes are in `UNRAID.md`.

## Help

[Open an issue](https://github.com/aon082910/card-hub/issues).
