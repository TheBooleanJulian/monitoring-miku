// node --test   The webhook + cron flow of worker.js against a real (embedded) Postgres: PGlite runs
// schema.sql; Telegram, GitHub, the gateway and fleet /healthz endpoints are stubbed through global fetch.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import worker from '../worker.js';

let pg;
before(async () => {
  pg = new PGlite();
  await pg.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
});
beforeEach(async () => {
  await pg.exec('truncate monitoring_miku.incidents');
});

const sql = async (strings, ...values) => {
  const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), '');
  return (await pg.query(text, values)).rows;
};
sql.end = async () => {};

const FLEET = JSON.stringify({
  canary: { name: 'bot-core-canary', repo: 'TheBooleanJulian/bot-core-canary', health_url: 'https://canary/healthz' },
  fleet: [{ name: 'miku-ocr', repo: 'TheBooleanJulian/miku-ocr', health_url: 'https://ocr/healthz' }]
});

function setup({ down = [], gatewayStatus = 200, gatewayKey = 'key1' } = {}) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.includes('api.telegram.org')) {
      calls.push({ method: u.split('/').pop(), body: JSON.parse(init.body || '{}') });
      return Response.json({ ok: true, result: { message_id: 1 } });
    }
    if (u.includes('raw.githubusercontent.com') && u.includes('workers-fleet.json')) return new Response(FLEET);
    if (u === 'https://canary/healthz') return Response.json({ status: 'pass', deployed_at: '2026-12-19T01:00:00Z' });
    if (u === 'https://ocr/healthz') {
      return down.includes('miku-ocr')
        ? Response.json({ status: 'fail', checks: { postgres: 'FAIL: write CONNECTION_CLOSED 24e78f9819009b1beb570a64a749690b.workers.alt:5432', gateway: 'ok' } }, { status: 503 })
        : Response.json({ status: 'pass', checks: { postgres: 'ok' } });
    }
    if (u.startsWith('https://api.github.com/repos/')) {
      return Response.json([
        { sha: 'abc1234deadbeef', commit: { message: 'feat: thing\n\ndetails', author: { date: '2026-12-19T01:02:03Z' } } }
      ]);
    }
    if (u.startsWith('https://llm.thebooleanjulian.dev/v1/usage/summary')) {
      if (gatewayStatus !== 200) return Response.json({ error: 'x' }, { status: gatewayStatus });
      return Response.json({ month: { month: '2026-12' }, budget: { spent_usd: 0 }, days: 30, from: 'a', to: 'b', totals: { requests: 3, cost_usd: 0.01 }, by_service: [], by_model: [] });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
  const env = {
    SQL: sql, BOT_TOKEN: '123:abc', WEBHOOK_SECRET: 's3', BOT_USERNAME: 'monitoringmikubot',
    TELEGRAM_OWNER_USER_ID: '7', TELEGRAM_OWNER_CHAT_ID: '7', TELEGRAM_ALLOWED_CHAT_IDS: '-100',
    GITHUB_TOKEN: 'ghp_x', LLM_GATEWAY_KEY: gatewayKey, FLEET_JSON: FLEET
  };
  return { env, calls };
}

const post = async (env, update, secret = 's3') => {
  const tasks = [];
  const res = await worker.fetch(new Request('https://x/webhook', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(update) }), env, { waitUntil: (p) => tasks.push(p) });
  await Promise.all(tasks);
  return res;
};
const msg = (text, { from = 7, chat = 7 } = {}) => ({ update_id: 1, message: { message_id: 10, from: { id: from }, chat: { id: chat, type: 'private' }, text } });
const sent = (calls) => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body);

test('rejects a webhook without the secret', async () => {
  const { env, calls } = setup();
  assert.equal((await post(env, msg('/status'), 'wrong')).status, 403);
  assert.equal(calls.length, 0);
});

test('auth: community chats can use /status, strangers are ignored, owner-only needs the owner', async () => {
  const { env, calls } = setup();
  await post(env, msg('/status', { from: 99, chat: -100 })); // allowed group chat
  assert.match(sent(calls).at(-1).text, /Fleet Status/);
  const n = calls.length;
  await post(env, msg('/status', { from: 99, chat: 555 })); // unlisted chat: dropped
  await post(env, msg('/usage', { from: 99, chat: -100 })); // non-owner: dropped
  assert.equal(calls.length, n);
  await post(env, msg('/usage')); // owner DM
  assert.match(sent(calls).at(-1).text, /tbj-llm usage/);
});

test('/status sweeps fleet healthz', async () => {
  const { env, calls } = setup({ down: ['miku-ocr'] });
  await post(env, msg('/status'));
  const text = sent(calls).at(-1).text;
  assert.match(text, /✅ \*bot-core-canary\*  `PASS`  ·  deployed 19 Dec 01:00/);
  assert.match(text, /❌ \*miku-ocr\*  `FAIL · postgres: write CONNECTION_CLOSED`/);
  assert.match(text, /Shared DB connections: \d+\/\d+/);
});

test('self is checked in-process and the canary goes through the CANARY binding', async () => {
  const { env, calls } = setup();
  env.BOT_NAME = 'monitoring-miku';
  env.CF_VERSION_METADATA = { timestamp: '2026-12-19T02:00:00Z' };
  env.FLEET_JSON = JSON.stringify({
    canary: { name: 'bot-core-canary', repo: 'TheBooleanJulian/bot-core-canary', health_url: 'https://canary/healthz' },
    fleet: [{ name: 'monitoring-miku', repo: 'TheBooleanJulian/monitoring-miku', health_url: 'https://self/healthz' }]
  });
  const viaBinding = [];
  env.CANARY = { fetch: async (url) => { viaBinding.push(String(url)); return Response.json({ status: 'pass' }); } };
  const publicFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.includes('workers-fleet.json')) throw new Error('offline'); // use FLEET_JSON
    if (u === 'https://canary/healthz' || u === 'https://self/healthz') throw new Error(`fetched ${u} publicly`);
    return publicFetch(url, init);
  };
  await post(env, msg('/refresh_registry'));
  await post(env, msg('/status'));
  const text = sent(calls).at(-1).text;
  assert.match(text, /✅ \*bot-core-canary\*  `PASS`/);
  assert.match(text, /✅ \*monitoring-miku\*  `PASS`  ·  deployed 19 Dec 02:00/);
  assert.deepEqual(viaBinding, ['https://canary/healthz']);
  // The fleet is cached at module level: put the default fleet back for the other tests.
  globalThis.fetch = publicFetch;
  await post(env, msg('/refresh_registry'));
});

test('/commits resolves bots and formats GitHub commits', async () => {
  const { env, calls } = setup();
  await post(env, msg('/commits miku-ocr'));
  assert.match(sent(calls).at(-1).text, /`abc1234` 2026-12-19 — feat: thing/);
  await post(env, msg('/commits'));
  assert.match(sent(calls).at(-1).text, /Available bots/);
  await post(env, msg('/commits nope'));
  assert.match(sent(calls).at(-1).text, /Unknown bot/);
});

test('cron sweep alerts once, stays quiet on repeat, then recovers', async () => {
  let s = setup({ down: ['miku-ocr'] });
  await worker.scheduled({ cron: '*/5 * * * *' }, s.env);
  assert.match(sent(s.calls).at(-1).text, /🚨 \*miku-ocr\* is DOWN\nStatus: `FAIL`.*\nReason: `postgres: write CONNECTION_CLOSED`\n.*Shared DB connections: \d+\/\d+/);
  assert.equal(sent(s.calls).at(-1).chat_id, '7');
  let rows = (await pg.query('select bot_key, down_since is not null as down, last_status from monitoring_miku.incidents order by bot_key')).rows;
  assert.deepEqual(rows.map((r) => [r.bot_key, r.down, r.last_status]), [['bot-core-canary', false, 'PASS'], ['miku-ocr', true, 'FAIL · postgres: write CONNECTION_CLOSED']]);
  const alertsAfterFirst = sent(s.calls).length;

  // Still down immediately after: state saved, no second alert.
  await worker.scheduled({ cron: '*/5 * * * *' }, s.env);
  assert.equal(sent(s.calls).length, alertsAfterFirst);

  // Back up: one recovery alert; /incidents then shows no active incident.
  s = setup();
  await worker.scheduled({ cron: '*/5 * * * *' }, s.env);
  assert.match(sent(s.calls).at(-1).text, /✅ \*miku-ocr\* is back online\n_Was down for .*_\nLast error: `FAIL · postgres/);
  await post(s.env, msg('/incidents'));
  assert.match(sent(s.calls).at(-1).text, /No active incidents/);
});

test('one bot whose state cannot be saved does not stop the sweep', async () => {
  const { env, calls } = setup({ down: ['miku-ocr'] });
  env.SQL = async (strings, ...values) => {
    if (values.includes('bot-core-canary')) throw new Error('write CONNECTION_CLOSED');
    return sql(strings, ...values);
  };
  await worker.scheduled({ cron: '*/5 * * * *' }, env);
  assert.match(sent(calls).at(-1).text, /miku-ocr\* is DOWN/);
});

test('/incidents shows an open incident with duration', async () => {
  const { env, calls } = setup({ down: ['miku-ocr'] });
  await worker.scheduled({ cron: '*/5 * * * *' }, env);
  await post(env, msg('/incidents'));
  const text = sent(calls).at(-1).text;
  assert.match(text, /🚨 \*miku-ocr\*  `FAIL · postgres: write CONNECTION_CLOSED`/);
  assert.match(text, /Down since:/);
});

test('retired Zeabur commands explain themselves; /help lists the new set', async () => {
  const { env, calls } = setup();
  for (const c of ['/logs miku-ocr', '/restart miku-ocr', '/deploy miku-ocr', '/debug miku-ocr']) {
    await post(env, msg(c));
    assert.match(sent(calls).at(-1).text, /retired/);
  }
  await post(env, msg('/help'));
  const help = sent(calls).at(-1).text;
  assert.match(help, /\/status/);
  assert.match(help, /\/usage/);
  assert.match(help, /retired/);
});

test('/usage without a gateway key explains the fix', async () => {
  const { env, calls } = setup({ gatewayKey: '' });
  await post(env, msg('/usage'));
  assert.match(sent(calls).at(-1).text, /Usage unavailable: LLM_GATEWAY_KEY is not set/);
});

test('healthz reports postgres', async () => {
  const { env } = setup();
  const res = await worker.fetch(new Request('https://x/healthz'), env, { waitUntil() {} });
  const body = await res.json();
  assert.equal(body.checks.postgres, 'ok');
});
