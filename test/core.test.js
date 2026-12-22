// node --test   Pure-function tests for core.js (ports of bot_registry / health_monitor / usage formatting).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  fleetFromJson, parseFleet, resolveBot, botListText, fmtDuration, decideTransition,
  failureReason, dbLoadText, fmtUsd, fmtCompact, parseDays, parseN, formatSummary
} from '../core.js';

test('fleetFromJson maps canary + fleet entries', () => {
  const bots = fleetFromJson({
    canary: { name: 'bot-core-canary', repo: 'TheBooleanJulian/bot-core-canary', health_url: 'https://c/healthz' },
    fleet: [{ name: 'miku-monday', repo: 'TheBooleanJulian/miku-monday', health_url: 'https://m/healthz' }]
  });
  assert.deepEqual(bots, [
    { key: 'bot-core-canary', name: 'bot-core-canary', repo: 'bot-core-canary', health_url: 'https://c/healthz', canary: true },
    { key: 'miku-monday', name: 'miku-monday', repo: 'miku-monday', health_url: 'https://m/healthz' }
  ]);
  assert.deepEqual(parseFleet('not json'), []);
});

test('resolveBot is case/punctuation-insensitive', () => {
  const bots = [{ key: 'miku-monday', name: 'miku-monday', repo: 'miku-monday', health_url: 'x' }];
  assert.equal(resolveBot(bots, 'MikuMonday').key, 'miku-monday');
  assert.equal(resolveBot(bots, 'miku_monday').key, 'miku-monday');
  assert.equal(resolveBot(bots, 'nope'), null);
  assert.match(botListText(bots), /`miku-monday`/);
});

test('fmtDuration', () => {
  assert.equal(fmtDuration(45), '45s');
  assert.equal(fmtDuration(125), '2m 5s');
  assert.equal(fmtDuration(3661), '1h 1m');
});

test('decideTransition: first alert, repeat after 30m, recovery', () => {
  const t0 = '2026-12-19T00:00:00.000Z';
  const fresh = { down_since: null, last_alerted: null, last_status: null };
  let r = decideTransition(fresh, false, 'FAIL', t0, 30);
  assert.equal(r.alert, 'down');
  assert.equal(r.state.down_since, t0);
  assert.equal(r.state.last_alerted, t0);

  // 10 minutes later, still down: no repeat alert, state carried.
  r = decideTransition(r.state, false, 'FAIL', '2026-12-19T00:10:00.000Z', 30);
  assert.equal(r.alert, null);
  assert.equal(r.state.down_since, t0);
  assert.equal(r.state.last_alerted, t0);

  // 31 minutes later: repeat alert.
  r = decideTransition(r.state, false, 'HTTP_503', '2026-12-19T00:31:00.000Z', 30);
  assert.equal(r.alert, 'down');
  assert.equal(r.state.last_status, 'HTTP_503');

  // Back up: recovered alert, state cleared.
  r = decideTransition(r.state, true, 'PASS', '2026-12-19T00:35:00.000Z', 30);
  assert.equal(r.alert, 'recovered');
  assert.deepEqual(r.state, { down_since: null, last_alerted: null, last_status: 'PASS' });

  // Healthy with no incident: no alert.
  assert.equal(decideTransition(fresh, true, 'PASS', t0).alert, null);
});

test('usage formatting helpers match the Python bot', () => {
  assert.equal(fmtUsd(0), '$0.00');
  assert.equal(fmtUsd(0.5), '$0.50');
  assert.equal(fmtUsd(0.5079), '$0.5079');
  assert.equal(fmtUsd(12.5), '$12.50');
  assert.equal(fmtUsd(1234.5), '$1,234.50');
  assert.equal(fmtUsd('x'), '—');
  assert.equal(fmtCompact(999), '999');
  assert.equal(fmtCompact(1500), '1.5K');
  assert.equal(fmtCompact(15000), '15K');
  assert.equal(fmtCompact(2_500_000), '2.5M');
  assert.equal(fmtCompact(20_000_000), '20M');
});

test('parseDays / parseN', () => {
  assert.equal(parseDays(['7']), 7);
  assert.equal(parseDays(['999']), 30);
  assert.equal(parseDays([]), 30);
  assert.equal(parseN(['miku-monday']), 5);
  assert.equal(parseN(['miku-monday', '--n=10']), 10);
  assert.equal(parseN(['miku-monday', '3']), 3);
  assert.equal(parseN(['miku-monday', '--n=99']), 20);
});

test('formatSummary renders month, budgets and ranges', () => {
  const text = formatSummary({
    month: { month: '2026-12' },
    budget: { spent_usd: 1.25, default_usd: 5, services: { 'miku-ocr': 2 }, spent_by_service: { 'miku-ocr': 1 }, alerts: [] },
    days: 7, from: '2026-12-13', to: '2026-12-19',
    totals: { requests: 10, failed: 1, fallback_requests: 2, tokens_in: 1000, tokens_cache_read: 500, tokens_cache_write: 0, tokens_out: 2000, cost_usd: 0.25, unpriced_requests: 0 },
    by_service: [{ service: 'miku-ocr', requests: 10, cost_usd: 0.25 }],
    by_model: []
  });
  assert.match(text, /Month to date \(2026-12\)/);
  assert.match(text, /Spend: \$1\.25/);
  assert.match(text, /Budget: \$5\.00 — 25\.0% used/);
  assert.match(text, /miku-ocr cap: \$1\.00 of \$2\.00 \(50\.0%\)/);
  assert.match(text, /Requests: 10 · 1 failed · 2 fallback/);
  assert.match(text, /Tokens: 3\.5K/);
  assert.match(text, /miku-ocr — 10 req · \$0\.25/);
  assert.match(formatSummary({ totals: { requests: 0 } }), /No requests recorded/);
});

test('failureReason lists only failing checks and hides connection details', () => {
  assert.equal(failureReason({ postgres: 'FAIL: Network connection lost.', gateway: 'ok' }), 'postgres: Network connection lost.');
  assert.equal(failureReason({ postgres: 'FAIL: bad postgres://u:p@h/db `x`', words: 'empty' }), 'postgres: bad <url> x ; words: empty');
  assert.equal(failureReason({ postgres: 'ok' }), '');
  assert.equal(failureReason(undefined), '');
});

test('dbLoadText warns when the shared database is nearly full', () => {
  assert.equal(dbLoadText({ used: 20, max: 60 }), 'Shared DB connections: 20/60');
  assert.equal(dbLoadText({ used: 59, max: 60 }), '⚠️ Shared DB connections: 59/60 (nearly full)');
  assert.equal(dbLoadText(null), '');
});
