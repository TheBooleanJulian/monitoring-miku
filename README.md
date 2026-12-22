<p align="center"><img src=".github/assets/hero.png" alt="MonitoringMiku: Fleet operations bot for the TheBooleanJulian Telegram bot ecosystem" width="100%"></p>

<div align="center">

# MonitoringMiku

**Fleet operations bot that monitors your Cloudflare Workers Telegram bots from a single chat interface.**

![Python](https://img.shields.io/badge/-Python-3776AB?logo=python&logoColor=white)
![Telegram](https://img.shields.io/badge/-Telegram-26A5E4?logo=telegram&logoColor=white)
![SQLite](https://img.shields.io/badge/-SQLite-003B57?logo=sqlite&logoColor=white)
![Claude](https://img.shields.io/badge/-Claude%20API-D4A017)
![Zeabur](https://img.shields.io/badge/-Zeabur-6C5CE7)
![License](https://img.shields.io/badge/license-AGPLv3%20%2B%20Commercial-00D4C8.svg)

</div>

---

## What it does

MonitoringMiku is the ops layer for the TheBooleanJulian bot fleet. It watches every bot in the [bot-core Workers fleet](https://github.com/TheBooleanJulian/thebooleanjulian-bot-core/blob/main/deploy/workers-fleet.json) — no hand-editing a bot list per new bot — and surfaces their `/healthz` status and commit history directly in Telegram. When something breaks, it alerts you proactively (first failure, then every 30 minutes, then once on recovery) and tracks incidents in Supabase.

> The Zeabur-era commands `/logs`, `/debug`, `/restart` and `/deploy` are **retired** on the Worker — they acted on Zeabur services, which no longer exist. The bot replies with an explanation instead of failing silently. Use `wrangler tail` / the Cloudflare dashboard for logs and deploys.

## Features

- **Fleet list from bot-core** — the monitored bots are the canary + `fleet[]` in `deploy/workers-fleet.json`, fetched from GitHub (with a `FLEET_JSON` var as offline fallback); `/refresh_registry` (owner) re-fetches on demand
- `/status` — live `/healthz` sweep of the whole fleet at a glance
- `/commits <bot>` — latest GitHub commits for any monitored repo
- `/incidents` — Supabase-persisted incident state that survives restarts
- `/usage [days]` — token and cost summary from the tbj-llm gateway (owner only): month-to-date spend, budgets and alerts, requests/tokens, top services and models
- Proactive alerts — DMs on downtime (every 5 min sweep), re-alerts every 30 min if still down, notifies on recovery. Each alert names the failing check and its error, plus how full the shared database is (`59/60` means bots are failing for lack of connections)
- `/healthz` + branded status page (bot-core)
- Owner-only auth guard for dev commands; community commands only in allowed chats

## Tech Stack

| Layer | Choice |
|---|---|
| Bot | Cloudflare Worker (webhook), [thebooleanjulian-bot-core](https://github.com/TheBooleanJulian/thebooleanjulian-bot-core) JS edition |
| Scheduling | Cron Trigger (`*/5 * * * *` health sweep) |
| Health checks | Each bot's `/healthz` |
| External APIs | GitHub REST (commits, fleet list), tbj-llm usage API |
| State | Supabase Postgres via Hyperdrive, schema `monitoring_miku` (incident state) |
| Hosting | Cloudflare Workers at monitoring-miku.thebooleanjulian.dev |

_The Python bot (polling, Zeabur registry discovery, `/debug` via the Anthropic API, `/admin` page) stays in the repo for rollback until the cutover is confirmed._

## Quick Start

```bash
git clone https://github.com/TheBooleanJulian/monitoring-miku.git
cd monitoring-miku
npm install
npm test            # Worker flow against an embedded Postgres, external APIs faked
```

_The legacy Python bot still runs with `pip install -r requirements.txt && python main.py` (see Configuration in git history); it is kept only for rollback._

## Configuration

On the Worker these are **secrets** (`npx wrangler secret put <NAME>`), except the vars noted:

| Variable | Required | Description |
|---|---|---|
| `BOT_TOKEN` | ✅ | From @BotFather (secret; was `TELEGRAM_BOT_TOKEN`) |
| `WEBHOOK_SECRET` | ✅ | Long random string Telegram sends back on every update (secret) |
| `TELEGRAM_OWNER_CHAT_ID` | ✅ | Your Telegram chat ID — incident alerts go here (secret) |
| `TELEGRAM_OWNER_USER_ID` | ✅ | Your Telegram user ID, gates owner-only commands (secret) |
| `TELEGRAM_ALLOWED_CHAT_IDS` |  | Extra chats where community commands work, comma-separated (secret; owner chat always included) |
| `GITHUB_TOKEN` | ✅ | Fine-grained PAT with `Contents: read` on your repos (secret) |
| `LLM_GATEWAY_KEY` |  | tbj-llm service key for `/usage` (secret; mint with tbj-llm's `scripts/new-service-key.mjs monitoring-miku`; add the hash to the gateway's `SERVICE_KEYS` and `monitoring-miku` to `USAGE_READERS`). Optional — without it `/usage` explains what's missing |
| `LLM_GATEWAY_URL` |  | tbj-llm gateway URL for `/usage`. Default `https://llm.thebooleanjulian.dev` (var in `wrangler.jsonc`) |
| `FLEET_JSON` |  | Offline fallback fleet list in workers-fleet.json shape (var in `wrangler.jsonc`) |

New bots need zero code changes — add them to bot-core's `deploy/workers-fleet.json` and they show up on the next sweep or `/refresh_registry`. The Zeabur-era vars (`ZEABUR_API_TOKEN`, `ANTHROPIC_API_KEY`, `ADMIN_TOKEN`) are only used by the legacy Python bot.

## Project Structure

```
monitoring-miku/
|-- worker.js                # webhook, commands, 5-min health sweep (production)
|-- core.js                  # fleet parsing, incident transitions, /usage formatting (pure)
|-- schema.sql               # copy of the thebooleanjulian-db migration, for tests
|-- wrangler.jsonc
|-- test/
|-- main.py                  # LEGACY Python entry point — async lifecycle, signal handling, middleware wiring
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

## Deployment (Cloudflare Workers)

Production is the Worker in `worker.js` (logic in `core.js`, incident state in Supabase schema `monitoring_miku`).

1. **Database.** In `thebooleanjulian-db`: `node scripts/apply.mjs <supabase.env> --only 20261219140000`, then `node scripts/provision.mjs <supabase.env> monitoring_miku <secrets/db>`. It prints a Hyperdrive id.
2. **Config.** Put that id in `wrangler.jsonc` and uncomment `hyperdrive` and `routes`.
3. **Secrets** (above), then `npx wrangler deploy`; open `/healthz` — postgres should say `ok`.
4. **Webhook.** `https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://monitoring-miku.thebooleanjulian.dev/webhook&secret_token=<WEBHOOK_SECRET>`, then suspend the Zeabur service (both pollers would otherwise fight over updates).
5. Add the repo to `thebooleanjulian-bot-core/deploy/workers-fleet.json` so bot-core updates redeploy it (MonitoringMiku then watches itself too).

Tests: `npm test` (fleet/incident/usage core logic plus the webhook and cron-sweep flow against an embedded Postgres, Telegram/GitHub/gateway/`/healthz` endpoints faked).

Rollback: point the webhook back / resume the Zeabur service. Incident state gathered on the Worker stays in Supabase and is not copied back to the legacy SQLite file.

## Status / Roadmap

- [x] Health monitoring with proactive Telegram alerts (Worker cron sweep of the bot-core fleet)
- [x] Claude AI log diagnosis (`/debug`) — legacy Python only; retired on the Worker (needs a gateway use case)
- [x] Zeabur restart and redeploy via API — legacy Python only; retired with Zeabur
- [x] Incident persistence across restarts (SQLite → Supabase `monitoring_miku`)
- [x] Owner-only auth (per-command rate limiting is not ported — commands are cheap reads)
- [x] bot-core `/healthz` + status page
- [ ] Multi-owner / team access support
- [ ] Per-bot alert thresholds and snooze
- [ ] `/debug` via a tbj-llm gateway use case

## Changelog

- **2026-12-19** — Ported to a Cloudflare Worker: the fleet is now bot-core's Workers fleet (`deploy/workers-fleet.json`) instead of Zeabur auto-discovery; `/status` sweeps each bot's `/healthz`; a 5-minute Cron Trigger replaces APScheduler and keeps the same alert policy (first failure, repeat 30m, recovery notice) with state in Supabase (`monitoring_miku.incidents`) instead of SQLite; `/admin` page and Zeabur commands (`/logs`, `/debug`, `/restart`, `/deploy`) are retired with explanatory replies. `/commits`, `/incidents` and `/usage` keep their behaviour. The Python bot stays in the repo until the cutover is confirmed.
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
