<p align="center"><img src=".github/assets/hero.png" alt="MonitoringMiku: Fleet operations bot for the TheBooleanJulian Telegram bot ecosystem" width="100%"></p>

<div align="center">

# MonitoringMiku

**Fleet operations bot that monitors, debugs, and operates your Zeabur-hosted Telegram bots from a single chat interface.**

![Python](https://img.shields.io/badge/-Python-3776AB?logo=python&logoColor=white)
![Telegram](https://img.shields.io/badge/-Telegram-26A5E4?logo=telegram&logoColor=white)
![SQLite](https://img.shields.io/badge/-SQLite-003B57?logo=sqlite&logoColor=white)
![Claude](https://img.shields.io/badge/-Claude%20API-D4A017)
![Zeabur](https://img.shields.io/badge/-Zeabur-6C5CE7)
![License](https://img.shields.io/badge/license-AGPLv3%20%2B%20Commercial-00D4C8.svg)

</div>

---

## What it does

MonitoringMiku is the ops layer for the TheBooleanJulian bot fleet. It **auto-discovers** every service across your tracked Zeabur projects — no hand-editing a bot list per new bot — and surfaces their health, logs, and commit history directly in Telegram. When something breaks, it alerts you proactively and can invoke Claude AI to diagnose the failure from logs and recent commits. You can restart or redeploy any service without leaving the chat.

## Features

- **Auto-discovered bot registry** — every service in your admin-selected Zeabur projects is a monitored bot unless excluded; `/refresh_registry` re-scans on demand, and it also re-scans every `REGISTRY_REFRESH_INTERVAL` seconds automatically
- **`/admin` web page** — pick which Zeabur projects to scan and untick non-bot services (databases, monitoring-miku itself, etc), instead of hand-editing CSV env vars
- **Landing page (`/`)** — public fleet status dashboard with a link through to `/admin`
- `/status` — live Zeabur deployment health for the whole fleet at a glance
- `/logs <bot>` — tail recent log lines; auto-sends as `.txt` if over Telegram's message limit
- `/debug <bot>` — Claude AI root-cause analysis combining recent logs and commits
- `/commits <bot>` — latest GitHub commits for any monitored repo
- `/restart <bot>` / `/deploy <bot>` — hot-restart or full redeploy via Zeabur API
- `/incidents` — SQLite-persisted incident state that survives restarts
- `/usage [days]` — token and cost summary from the tbj-llm gateway (owner only): month-to-date spend, budgets and alerts, requests/tokens, top services and models
- Proactive alerts — DMs on downtime, re-alerts every 30 min if still down, notifies on recovery
- `/health` + `/status` HTTP endpoints for Zeabur uptime monitoring (aiohttp)
- Owner-only auth guard, per-command rate limiting, and per-handler error boundaries

## Tech Stack

| Layer | Choice |
|---|---|
| Bot | python-telegram-bot 21.9 (polling) |
| AI | Claude API (Anthropic) |
| Scheduling | APScheduler |
| Health server | aiohttp |
| External APIs | Zeabur GraphQL, GitHub REST |
| State | SQLite (incident persistence) |
| Hosting | Zeabur (GitHub CI/CD, feature → dev → main) |

## Quick Start

```bash
git clone https://github.com/TheBooleanJulian/monitoring-miku.git
cd monitoring-miku
python -m venv venv
source venv/bin/activate      # Windows: venv\Scripts\activate
pip install -r requirements.txt
cp .env.example .env
# Edit .env — see Configuration below
python main.py
```

## Configuration

| Variable | Required | Description |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | ✅ | From @BotFather |
| `TELEGRAM_OWNER_CHAT_ID` | ✅ | Your Telegram chat ID (from @userinfobot) |
| `TELEGRAM_OWNER_USER_ID` | ✅ | Your Telegram user ID (same as chat ID for DMs) |
| `ZEABUR_API_TOKEN` | ✅ | Zeabur dashboard → Account → Developer |
| `GITHUB_TOKEN` | ✅ | Fine-grained PAT with `Contents: read` on your repos |
| `ANTHROPIC_API_KEY` | ✅ | console.anthropic.com |
| `ADMIN_TOKEN` | ✅ | Guards the `/admin` discovery-config page. Generate with `python -c "import secrets; print(secrets.token_urlsafe(32))"` |
| `REGISTRY_REFRESH_INTERVAL` |  | Seconds between auto-discovery re-scans. Default `1800` (30 min). Run `/refresh_registry` in chat to re-scan immediately after deploying a new bot. |
| `LLM_GATEWAY_URL` |  | tbj-llm gateway URL for `/usage`. Default `https://llm.thebooleanjulian.dev` |
| `LLM_GATEWAY_KEY` |  | tbj-llm service key for `/usage` (mint with tbj-llm's `scripts/new-service-key.mjs monitoring-miku`; add the hash to the gateway's `SERVICE_KEYS` and `monitoring-miku` to `USAGE_READERS`). Optional — without it `/usage` explains what's missing |

Which Zeabur projects to scan and which discovered services to exclude is configured at **`https://<your-deployment>/admin`** — sign in with `ADMIN_TOKEN` (sets a session cookie; the token itself never appears in a URL, so it can't leak into logs or browser history), check the projects you want scanned, untick any non-bot services (databases, monitoring-miku itself, repo-tracker, etc), and hit save. It re-runs discovery immediately.

> Migrating from an older deployment? The old `ZEABUR_PROJECT_IDS` / `ZEABUR_EXCLUDED_SERVICE_IDS` CSV env vars are still read once, only to seed the admin page's config on first startup if it's empty — after that they're ignored and `/admin` is authoritative.

New bots need zero code changes — deploy them into a tracked project and they show up on the next refresh. Optional per-bot polish (custom emoji, description, or a `github_repo` override when name-matching doesn't land) can be set directly in the `registry_overrides` table in `monitor_state.db`.

## Project Structure

```
monitoring-miku/
├── main.py                  # Entry point — async lifecycle, signal handling, middleware wiring
├── config.py                # Env vars + startup validation
├── logging_setup.py         # Rotating file handler + stdout stream
├── health_server.py         # aiohttp /health + /status endpoints, mounts landing + admin_ui
├── landing.py               # / — public fleet status dashboard, links to /admin
├── admin_ui.py              # /admin web page — pick Zeabur projects/services to scan
├── admin_config.py          # SQLite-backed discovery config (project_ids, excluded_service_ids)
├── bot_registry.py          # Auto-discovered bot registry (Zeabur + GitHub, SQLite-cached)
├── middleware/
│   ├── auth.py              # Owner/community filters
│   ├── rate_limit.py        # Token-bucket rate limiting per command
│   └── error_boundary.py    # Per-handler + global error handling
├── handlers/
│   ├── help.py              # /start, /help
│   ├── status.py            # /status
│   ├── logs.py              # /logs <bot>
│   ├── debug.py             # /debug <bot>
│   ├── ops.py               # /restart, /deploy
│   ├── commits.py           # /commits <bot>
│   ├── incidents.py         # /incidents
│   └── usage.py             # /usage [days] — tbj-llm token + cost summary
├── services/
│   ├── zeabur.py            # Zeabur GraphQL API client
│   ├── github.py            # GitHub REST API client
│   ├── claude_debug.py      # Anthropic AI log analysis
│   └── llm_usage.py         # tbj-llm usage summary API client
├── monitor/
│   └── health_monitor.py    # APScheduler cron + SQLite incident state
├── requirements.txt
├── .env.example
└── zeabur.json
```

## Screenshots

_Screenshots coming soon._ The repo includes a public landing page (`landing.py`) and an `/admin` configuration page (`admin_ui.py`), but no screenshots are checked into the repo yet.

## Deployment

Deployed on Zeabur via GitHub CI/CD. Push to `main` triggers deploy. `zeabur.json` defines the service configuration. The bot runs in polling mode — no public IP or webhook required.

## Status / Roadmap

- [x] Health monitoring with proactive Telegram alerts
- [x] Claude AI log diagnosis (`/debug`)
- [x] Zeabur restart and redeploy via API
- [x] SQLite incident persistence across restarts
- [x] Owner-only auth + rate limiting + error boundaries
- [x] aiohttp health endpoints for Zeabur uptime checks
- [ ] Multi-owner / team access support
- [ ] Per-bot alert thresholds and snooze

## Changelog

- **Dec 2026** — Owner-only `/usage [days]` command: token and cost summary from the tbj-llm gateway (`services/llm_usage.py`)
- **Jul 2026** — Initial release: full fleet ops bot with health monitoring, Claude AI debugging, Zeabur restart/deploy, GitHub commit tailing, SQLite incident persistence, aiohttp health server, and production middleware (auth, rate limiting, error boundaries)

<!-- tbj:license:start · managed by tbj-brand — edits inside are overwritten -->
## License

This project is dual licensed.

- **Community Edition** — [GNU Affero General Public License v3 (AGPLv3)](LICENSE). Free to use, modify, and self-host. If you distribute a modified version or run it as a network service, you must make the corresponding source available.
- **Commercial License** — for organisations that want to embed, modify, or distribute this software without AGPLv3's obligations. See [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md).
<!-- tbj:license:end -->

---

<div align="center">
<sub>Built by <a href="https://github.com/TheBooleanJulian">@TheBooleanJulian</a></sub>
</div>
