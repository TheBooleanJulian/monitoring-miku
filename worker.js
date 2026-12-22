// MonitoringMiku on Cloudflare Workers. Replaces the Python polling bot on Zeabur.
//
//   POST /webhook   Telegram updates, checked against WEBHOOK_SECRET
//   cron */5        fleet health sweep: /healthz per bot, incident alerts to the owner chat
//   GET  /healthz   bot-core health JSON; / and /status branded page
//
// The fleet is the bot-core Workers fleet (deploy/workers-fleet.json in thebooleanjulian-bot-core),
// fetched from GitHub with the FLEET_JSON var as fallback. Zeabur-era commands that acted on Zeabur
// services (/logs, /restart, /deploy, /debug) are retired — see README. Incident state lives in
// Supabase schema monitoring_miku.

import { log, api, verifyWebhook, parseCommand, healthz, statusPage, serveBrand } from 'thebooleanjulian-bot-core';
import { withDb, dbCheck } from 'thebooleanjulian-bot-core/db';
import {
  parseFleet, resolveBot, botListText, fmtDuration, fmtWhen,
  decideTransition, failureReason, statusText, dbLoadText, parseDays, parseN, formatSummary
} from './core.js';

const FLEET_URL = 'https://raw.githubusercontent.com/TheBooleanJulian/thebooleanjulian-bot-core/main/deploy/workers-fleet.json';
const RETIRED = new Set(['debug', 'logs', 'restart', 'deploy']);
const OWNER_ONLY = new Set(['usage', 'refresh_registry']);

// ── fleet ─────────────────────────────────────────────────────────────────────
let fleetCache = null;
async function getFleet(env, force = false) {
  if (fleetCache && !force) return fleetCache;
  try {
    const res = await fetch(FLEET_URL, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`fleet ${res.status}`);
    const bots = parseFleet(await res.text());
    if (!bots.length) throw new Error('fleet empty');
    fleetCache = bots;
    return bots;
  } catch (err) {
    log.warn('fleet fetch failed, using FLEET_JSON fallback', { error: err.message });
    fleetCache = parseFleet(env.FLEET_JSON || '[]');
    return fleetCache;
  }
}

// ── storage (schema monitoring_miku) ──────────────────────────────────────────
const store = {
  state: async (env, key) => {
    const row = (await withDb(env, null, (sql) =>
      sql`select down_since, last_alerted, last_status from monitoring_miku.incidents where bot_key = ${key}`))[0];
    return {
      down_since: row?.down_since ? new Date(row.down_since).toISOString() : null,
      last_alerted: row?.last_alerted ? new Date(row.last_alerted).toISOString() : null,
      last_status: row?.last_status ?? null
    };
  },
  save: (env, key, state) => withDb(env, null, (sql) => sql`
    insert into monitoring_miku.incidents (bot_key, down_since, last_alerted, last_status)
    values (${key}, ${state.down_since}, ${state.last_alerted}, ${state.last_status})
    on conflict (bot_key) do update set
      down_since = excluded.down_since, last_alerted = excluded.last_alerted, last_status = excluded.last_status`),
  all: async (env) => {
    const rows = await withDb(env, null, (sql) =>
      sql`select bot_key, down_since, last_alerted, last_status from monitoring_miku.incidents`);
    return new Map(rows.map((r) => [r.bot_key, {
      down_since: r.down_since ? new Date(r.down_since).toISOString() : null,
      last_alerted: r.last_alerted ? new Date(r.last_alerted).toISOString() : null,
      last_status: r.last_status
    }]));
  }
};

// Every bot shares one Postgres, so a full connection pool there fails them all at random. Best effort: null on error.
async function dbLoad(env) {
  try {
    const [row] = await withDb(env, null, (sql) => sql`
      select sum(numbackends)::int as used, current_setting('max_connections')::int as max from pg_stat_database`);
    return row;
  } catch (err) {
    log.warn('db load check failed', { error: err.message });
    return null;
  }
}

// ── health checks ─────────────────────────────────────────────────────────────
// Two entries are not fetched over the public internet:
// - this Worker itself: a Worker fetching its own hostname loops back and Cloudflare answers 522, so it
//   reports in-process (database check + deploy time), the same data its /healthz would serve;
// - the canary: it lives only on workers.dev, which same-account Worker subrequests do not reach
//   reliably (HTTP 404 from the cron sweep), so it goes through the CANARY service binding when bound.
async function checkBot(env, bot) {
  if (bot.key === env.BOT_NAME) {
    const db = await dbCheck(env, null);
    return { up: db === 'ok', status: db === 'ok' ? 'PASS' : 'FAIL', reason: failureReason({ postgres: db }), deployed_at: env.CF_VERSION_METADATA?.timestamp };
  }
  const fetcher = bot.canary && env.CANARY ? env.CANARY : globalThis;
  let res;
  try {
    res = await fetcher.fetch(bot.health_url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'monitoring-miku' } });
  } catch (err) {
    return { up: false, status: 'UNREACHABLE', reason: failureReason({ [err.name]: err.message }) };
  }
  const body = await res.clone().json().catch(() => null);
  if (body && typeof body.status === 'string') {
    const up = body.status === 'pass';
    return { up, status: up ? 'PASS' : 'FAIL', reason: up ? '' : failureReason(body.checks), deployed_at: body.deployed_at };
  }
  if (res.status >= 500) return { up: false, status: `HTTP_${res.status}` };
  return { up: res.ok, status: res.ok ? 'PASS' : `HTTP_${res.status}` };
}

// ── telegram helpers ──────────────────────────────────────────────────────────
const send = (env, chatId, text, extra = {}) => api(env, 'sendMessage', { chat_id: chatId, text, ...extra });
const sendMd = (env, chatId, text) => send(env, chatId, text, { parse_mode: 'Markdown' });

const isOwner = (env, userId) => String(userId) === String(env.TELEGRAM_OWNER_USER_ID || '');
function isCommunity(env, chatId, userId) {
  if (isOwner(env, userId)) return true;
  const allowed = new Set(String(env.TELEGRAM_ALLOWED_CHAT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
  if (env.TELEGRAM_OWNER_CHAT_ID) allowed.add(String(env.TELEGRAM_OWNER_CHAT_ID));
  return allowed.has(String(chatId));
}

// ── commands ──────────────────────────────────────────────────────────────────
function helpText(bots) {
  return [
    '🎐 *MonitoringMiku*',
    '_Your fleet command centre (Cloudflare Workers fleet)_',
    '',
    '*Commands:*',
    '`/status` — health of all bots at a glance',
    '`/commits <bot>` — recent GitHub commits',
    '`/incidents` — show persisted incident state',
    '`/usage` — tbj-llm token + cost usage  _(owner only; add `7` / `14` / `90` for the range)_',
    '`/refresh_registry` — re-fetch the fleet list  _(owner only)_',
    '',
    '*Bots you can target:*',
    botListText(bots),
    '',
    '*Examples:*',
    '`/commits miku-monday`',
    '`/status`',
    '',
    '_Zeabur-era commands (/logs, /debug, /restart, /deploy) are retired._'
  ].join('\n');
}

async function cmdStatus(env, chatId) {
  const bots = await getFleet(env);
  const lines = ['*MonitoringMiku · Fleet Status*', ''];
  let allOk = true;
  for (const bot of bots) {
    const r = await checkBot(env, bot);
    if (!r.up) allOk = false;
    const deployed = r.deployed_at ? `  ·  deployed ${fmtWhen(r.deployed_at)}` : '';
    lines.push(`${r.up ? '✅' : '❌'} *${bot.name}*  \`${statusText(r)}\`${deployed}`);
  }
  const load = allOk ? '' : dbLoadText(await dbLoad(env));
  if (load) lines.push('', load);
  lines.push('', allOk ? '_All systems operational_' : '_Run /incidents for tracked state_');
  return sendMd(env, chatId, lines.join('\n'));
}

async function cmdCommits(env, chatId, args) {
  const bots = await getFleet(env);
  const words = args.split(/\s+/).filter(Boolean);
  if (!words[0]) return sendMd(env, chatId, 'Please specify a bot.\n\n*Available bots:*\n' + botListText(bots));
  const bot = resolveBot(bots, words[0]);
  if (!bot) return sendMd(env, chatId, `Unknown bot: \`${words[0]}\`\n\n*Available bots:*\n` + botListText(bots));

  const n = parseN(words);
  const owner = env.GITHUB_OWNER || 'TheBooleanJulian';
  const headers = { Accept: 'application/vnd.github.v3+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'monitoring-miku' };
  if (env.GITHUB_TOKEN) headers.Authorization = `Bearer ${env.GITHUB_TOKEN}`;
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${bot.repo}/commits?per_page=${n}`, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`GitHub ${res.status}`);
    const raw = await res.json();
    if (!raw.length) return sendMd(env, chatId, `No commits found for \`${bot.repo}\`.`);
    const lines = [`📦 *${bot.name}* · last ${raw.length} commits\n`];
    for (const c of raw) {
      lines.push(`\`${String(c.sha).slice(0, 7)}\` ${String(c.commit?.author?.date || '').slice(0, 10)} — ${String(c.commit?.message || '').split('\n')[0].slice(0, 72)}`);
    }
    lines.push(`\n[View on GitHub](https://github.com/${owner}/${bot.repo}/commits)`);
    return sendMd(env, chatId, lines.join('\n'));
  } catch (err) {
    log.error('commits failed', { error: err.message });
    return sendMd(env, chatId, `❌ Failed to fetch commits for *${bot.name}*:\n\`${err.message}\``);
  }
}

async function cmdIncidents(env, chatId) {
  const bots = await getFleet(env);
  const states = await store.all(env);
  const now = Date.now();
  const lines = ['*MonitoringMiku · Incident State*\n'];
  let any = false;
  for (const bot of bots) {
    const st = states.get(bot.key) || { down_since: null, last_alerted: null, last_status: null };
    const lastStatus = st.last_status || '—';
    if (st.down_since) {
      any = true;
      const duration = fmtDuration((now - Date.parse(st.down_since)) / 1000);
      const alerted = st.last_alerted ? `  ·  last alerted ${Math.floor((now - Date.parse(st.last_alerted)) / 60000)}m ago` : '';
      lines.push(`🚨 *${bot.name}*  \`${lastStatus}\`\n   Down since: ${fmtWhen(st.down_since)} UTC (${duration})${alerted}`);
    } else {
      lines.push(`✅ *${bot.name}*  \`${lastStatus}\`  — no active incident`);
    }
  }
  if (!any) lines.push('\n_No active incidents tracked._');
  lines.push('\n_State persisted in Supabase (monitoring_miku.incidents)_');
  return sendMd(env, chatId, lines.join('\n'));
}

async function fetchUsage(env, days) {
  // Mirrors services/llm_usage.fetch_summary's safe-error messages.
  if (!env.LLM_GATEWAY_KEY) {
    throw new Error('LLM_GATEWAY_KEY is not set — add a tbj-llm service key to the Worker secrets and list that service in the gateway’s USAGE_READERS variable.');
  }
  const base = String(env.LLM_GATEWAY_URL || 'https://llm.thebooleanjulian.dev').replace(/\/+$/, '');
  let res;
  try {
    res = await fetch(`${base}/v1/usage/summary?days=${days}`, {
      headers: { Authorization: `Bearer ${env.LLM_GATEWAY_KEY}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    throw new Error(`could not reach tbj-llm (${err.name})`);
  }
  if (res.status === 401) throw new Error('tbj-llm rejected the service key (401) — check LLM_GATEWAY_KEY.');
  if (res.status === 403) throw new Error('this service may not read usage (403) — add its name to USAGE_READERS on the gateway.');
  if (!res.ok) throw new Error(`tbj-llm returned HTTP ${res.status}.`);
  return res.json().catch(() => { throw new Error('tbj-llm returned a non-JSON response.'); });
}

async function onMessage(env, message) {
  const chatId = message.chat.id;
  const userId = message.from?.id;
  const cmd = parseCommand(message.text, env.BOT_USERNAME);
  if (!cmd) return undefined;

  if (RETIRED.has(cmd.name)) {
    if (!isCommunity(env, chatId, userId)) return undefined;
    return send(env, chatId,
      `⚠️ /${cmd.name} was a Zeabur-era command and is retired — MonitoringMiku now watches the Cloudflare Workers fleet. ` +
      'Use wrangler / the Cloudflare dashboard to deploy and read logs.');
  }
  if (OWNER_ONLY.has(cmd.name)) {
    if (!isOwner(env, userId)) return undefined; // owner filter: silently drop, as before
  } else if (!isCommunity(env, chatId, userId)) {
    return undefined;
  }

  if (cmd.name === 'start' || cmd.name === 'help') return sendMd(env, chatId, helpText(await getFleet(env)));
  if (cmd.name === 'status') return cmdStatus(env, chatId);
  if (cmd.name === 'commits') return cmdCommits(env, chatId, cmd.args);
  if (cmd.name === 'incidents') return cmdIncidents(env, chatId);
  if (cmd.name === 'refresh_registry') {
    const bots = await getFleet(env, true);
    return sendMd(env, chatId, `🔁 Fleet refreshed: ${bots.length} bot(s)\n` + botListText(bots));
  }
  if (cmd.name === 'usage') {
    const days = parseDays(cmd.args.split(/\s+/).filter(Boolean));
    try {
      const data = await fetchUsage(env, days);
      return send(env, chatId, formatSummary(data).slice(0, 3900)); // plain text, as before
    } catch (err) {
      log.error('usage failed', { error: err.message });
      return send(env, chatId, `❌ Usage unavailable: ${err.message}`);
    }
  }
  return undefined;
}

async function handleUpdate(env, update) {
  try {
    if (update.message) await onMessage(env, update.message);
  } catch (err) {
    log.error('update failed', { update_id: update.update_id, error: err.message });
  }
}

// ── health sweep (port of monitor/health_monitor.run_health_checks) ───────────
async function healthSweep(env) {
  const bots = await getFleet(env);
  const repeatMinutes = Number(env.ALERT_REPEAT_MINUTES) || 30;
  const ownerChat = env.TELEGRAM_OWNER_CHAT_ID;
  for (const bot of bots) {
    try {
      await sweepBot(env, bot, repeatMinutes, ownerChat);
    } catch (err) { // e.g. our own database is unreachable: keep checking (and logging) the other bots
      log.error('sweep failed for bot', { bot: bot.key, error: err.message });
    }
  }
}

async function sweepBot(env, bot, repeatMinutes, ownerChat) {
  const r = await checkBot(env, bot);
  if (!r.up) log.warn('health check failed', { bot: bot.key, status: r.status, reason: r.reason });
  const state = await store.state(env, bot.key);
  const nowIso = new Date().toISOString();
  const { alert, state: next } = decideTransition(state, r.up, statusText(r), nowIso, repeatMinutes);
  await store.save(env, bot.key, next);
  if (!alert || !ownerChat) return;
  if (alert === 'recovered') {
    const downFor = fmtDuration((Date.now() - Date.parse(state.down_since)) / 1000);
    await sendMd(env, ownerChat, `✅ *${bot.name}* is back online\n_Was down for ${downFor}_${state.last_status ? `\nLast error: \`${state.last_status}\`` : ''}`);
    log.info('recovered', { bot: bot.key });
  } else {
    const downFor = fmtDuration((Date.now() - Date.parse(next.down_since)) / 1000);
    const load = dbLoadText(await dbLoad(env));
    await sendMd(env, ownerChat, `🚨 *${bot.name}* is DOWN\nStatus: \`${r.status}\`  ·  Down for: ${downFor}` +
      `${r.reason ? `\nReason: \`${r.reason}\`` : ''}${load ? `\n${load}` : ''}\n\n_/status for the fleet picture_`);
    log.warn('alert sent', { bot: bot.key, status: r.status, reason: r.reason });
  }
}

// ── http ────────────────────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    const brand = serveBrand(request);
    if (brand) return brand;
    if (pathname === '/healthz') {
      return healthz(env, { checks: { postgres: await dbCheck(env, ctx) } });
    }
    if (pathname === '/' || pathname === '/status') {
      return statusPage(env, {
        name: 'MonitoringMiku',
        username: env.BOT_USERNAME ? `@${env.BOT_USERNAME}` : '',
        icon: '🎐',
        description: 'Fleet command centre: watches every Cloudflare Workers bot’s /healthz, tracks incidents in Supabase, and reports tbj-llm usage.',
        ok: (await dbCheck(env, ctx)) === 'ok',
        commands: [['/status', 'Fleet health at a glance'], ['/incidents', 'Tracked incident state'], ['/commits <bot>', 'Recent GitHub commits'], ['/usage', 'LLM token + cost summary (owner)']]
      });
    }
    if (pathname === '/webhook' && request.method === 'POST') {
      if (!verifyWebhook(request, env)) return new Response('forbidden', { status: 403 });
      const update = await request.json().catch(() => null);
      if (update) ctx.waitUntil(handleUpdate(env, update));
      return new Response('ok');
    }
    return new Response('not found', { status: 404 });
  },

  async scheduled(_controller, env) {
    try {
      await healthSweep(env);
    } catch (err) {
      log.error('health sweep failed', { error: err.message });
    }
  }
};
