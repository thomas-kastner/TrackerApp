# TrackerApp

A task and follow-up tracker in the smarterSec platform style, built as a single HTML page.

## What it does

- **Overview** cards: All items plus freely defined cards, each showing one or more categories.
- **Item numbers**: every item has a unique 5-digit number (10001–99999), shown in the table, the editor and the change log, and searchable. A new item takes the lowest free number, so numbers of deleted items are reused first.
- **Items** table with search and filters for status, card or category and company. Sort by several columns at once (e.g. category, then company, then priority), each ascending or descending: click a column title, Shift+click adds it as the next level. Each card remembers its own filters.
- **Statuses** set up by Admins: names (English/German), order, colour, closed (like Done) and the overview card row they count in. Removing a status moves its items to another one.
- **Due**: open end, one date (optional time) or a repeat rule (every N days / weeks on chosen weekdays / months / years, on a day or the nth weekday, with time, start and end).
- **Notes** with formatting, lists, screenshots and attachments.
- **Jobs** (own server): scheduled mails, e.g. every weekday at 6:00 the overdue items to any addresses, with an Excel file attached. Items are selected with a small filter language (English or German, e.g. `overdue and prio >= high`) or, for Admins, a sandboxed JavaScript snippet. The same filter works in the **Query** bar above the item list. The mail server is set in Settings → Mail (password stored encrypted).
- **Change log** of every create, edit, status change and delete, with a date-range delete for Admins.
- **Users** with the roles Admin, Member and Read-only. English and German.

## Where it runs

| Where | Data | Sign-in and roles |
|---|---|---|
| Own server (Docker) | PostgreSQL | Keycloak (user/password, optional MFA), roles in the tracker |
| Published on claude.ai | Shared database of the artifact | Claude account, Share menu |
| Opened from this folder in a browser | This browser only | Local test sign-in, protects nothing |

## Own server

```sh
cp .env.example .env    # fill in
docker compose up -d --build
```

Installation, users and MFA, backup, updates and security: [docs/BETRIEB.md](docs/BETRIEB.md) (German).

| Path | Contents |
|---|---|
| `trackerapp.html` | The page (same file for all three ways of running) |
| `server/` | Node.js backend: REST API, Keycloak sign-in, live updates, files, reminders, import |
| `server/migrations/` | PostgreSQL schema |
| `docker-compose.yml`, `Caddyfile` | Caddy, app, PostgreSQL, Keycloak, backup, optional ClamAV and Uptime Kuma |
| `keycloak/import/` | Realm `trackerapp` (client, password policy, brute-force protection, TOTP) |
| `backup/backup.sh` | Nightly database and file backup |
| `.github/workflows/docker.yml` | Builds `ghcr.io/<owner>/trackerapp` |

## Local test of the page alone

```powershell
Start-Process .\trackerapp.html
```
