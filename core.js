// MonitoringMiku core (pure functions): fleet registry, incident transitions, /usage formatting.
// Ported from bot_registry.py / monitor/health_monitor.py / handlers/usage.py. The fleet now comes from
// thebooleanjulian-bot-core's deploy/workers-fleet.json (the Cloudflare Workers bots), not Zeabur projects.

const normalize = (s) => String(s || '').toLowerCase().replace(/[-_\s]/g, '');

/** workers-fleet.json ({canary, fleet:[{name, repo, health_url}]}) → monitor entries {key, name, repo, health_url}.
 *  The canary entry also gets canary: true (worker.js reaches it through the CANARY service binding). */
export function fleetFromJson(data) {
  const toEntry = (e) => ({
    key: e.name,
    name: e.name,
    repo: String(e.repo || '').split('/').pop(),
    health_url: e.health_url || ''
  });
  const out = [];
  if (data?.canary) out.push({ ...toEntry(data.canary), canary: true });
  for (const e of data?.fleet || []) out.push(toEntry(e));
  return out.filter((b) => b.key && b.health_url);
}

export function parseFleet(text) {
  try {
    return fleetFromJson(JSON.parse(text));
  } catch {
    return [];
  }
}

/** Case/punctuation-insensitive lookup by key or name (bot_registry.resolve_bot). */
export function resolveBot(bots, raw) {
  const norm = normalize(raw);
  return bots.find((b) => b.key === raw || normalize(b.key) === norm || normalize(b.name) === norm) || null;
}

export function botListText(bots) {
  if (!bots.length) return '  _(none discovered yet — try /refresh_registry)_';
  return bots.map((b) => `  🤖 \`${b.key}\``).join('\n');
}

export function fmtDuration(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtWhen(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso || '').slice(0, 16);
  return `${String(d.getUTCDate()).padStart(2, '0')} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

// ── failure reasons ───────────────────────────────────────────────────────────
/** Why a bot failed, from its bot-core /healthz `checks` ({postgres: 'ok' | 'FAIL: <reason>'}), as one short line.
 *  Safe inside Markdown backticks; connection strings and Hyperdrive's random hostnames are removed. */
export function failureReason(checks) {
  return Object.entries(checks || {})
    .filter(([, v]) => v !== 'ok')
    .map(([name, v]) => `${name}: ${String(v).replace(/^FAIL:\s*/, '')}`)
    .join('; ')
    .replace(/\w+:\/\/\S+/g, '<url>')
    .replace(/\s*\b[0-9a-f]{32}\.\S+/g, '')
    .replace(/[`\s]+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** 'FAIL' + reason, as stored in incidents.last_status and shown in alerts. */
export const statusText = (r) => (r.reason ? `${r.status} · ${r.reason}` : r.status);

/** One line on how full the shared database is ({used, max}), flagged from 90%. '' when unknown. */
export function dbLoadText(load) {
  if (!load?.max) return '';
  const full = load.used / load.max >= 0.9;
  return `${full ? '⚠️ ' : ''}Shared DB connections: ${load.used}/${load.max}${full ? ' (nearly full)' : ''}`;
}

// ── incident state transitions (health_monitor._check_bot) ────────────────────
// State: {down_since: ISO|null, last_alerted: ISO|null, last_status: string|null}
/**
 * Decide the alert for one health sweep. Returns {alert: 'down'|'recovered'|null, state} (the state to persist).
 * Alert on first failure, repeat after repeatMinutes, and once on recovery.
 */
export function decideTransition(state, isUp, status, nowIso, repeatMinutes = 30) {
  const now = Date.parse(nowIso);
  if (isUp) {
    const alert = state.down_since ? 'recovered' : null;
    return { alert, state: { down_since: null, last_alerted: null, last_status: status } };
  }
  const downSince = state.down_since || nowIso;
  const sinceAlertMin = state.last_alerted ? (now - Date.parse(state.last_alerted)) / 60000 : Infinity;
  if (sinceAlertMin >= repeatMinutes) {
    return { alert: 'down', state: { down_since: downSince, last_alerted: nowIso, last_status: status } };
  }
  return { alert: null, state: { down_since: downSince, last_alerted: state.last_alerted, last_status: status } };
}

// ── /usage formatting (handlers/usage.py) ─────────────────────────────────────

export function fmtUsd(value) {
  const v = Number(value);
  if (!Number.isFinite(v)) return '—';
  if (v === 0) return '$0.00';
  if (v < 0.0001) return '<$0.0001';
  if (v < 1) {
    let s = v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.00');
    if ((s.split('.')[1] || '').length < 2) s = v.toFixed(2);
    return `$${s}`;
  }
  if (v < 100) return `$${v.toFixed(2)}`;
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function fmtCompact(value) {
  const v = Math.trunc(Number(value) || 0);
  if (v >= 1e9) return `${Math.round(v / 1e9)}B`;
  if (v >= 1e7) return `${Math.round(v / 1e6)}M`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e4) return `${Math.round(v / 1e3)}K`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
}

export const fmtInt = (value) => Math.trunc(Number(value) || 0).toLocaleString('en-US');

export function parseDays(args) {
  const n = Number(args?.[0]);
  return Number.isInteger(n) && 1 <= n && n <= 90 ? n : 30;
}

/** /commits --n (handlers/commits._parse_n): --n=5 or a bare number, clamped to 20, default 5. */
export function parseN(args) {
  for (const arg of (args || []).slice(1)) {
    const m = /^--n=(\d+)$/.exec(arg) || /^(\d+)$/.exec(arg);
    if (m) return Math.min(Number(m[1]), 20);
  }
  return 5;
}

export function formatSummary(data) {
  const month = data?.month || {};
  const budget = data?.budget || {};
  const totals = data?.totals || {};
  const lines = ['📊 tbj-llm usage', ''];

  const monthKey = month.month || budget.month || 'this month';
  const spent = budget.spent_usd || 0;
  lines.push(`Month to date (${monthKey})`, `Spend: ${fmtUsd(spent)}`);
  if (budget.default_usd) {
    lines.push(`Budget: ${fmtUsd(budget.default_usd)} — ${((Number(spent) / Number(budget.default_usd)) * 100).toFixed(1)}% used`);
  } else {
    lines.push('Budget: none set');
  }
  const spentByService = budget.spent_by_service || {};
  for (const svc of Object.keys(budget.services || {}).sort()) {
    const cap = budget.services[svc];
    if (!cap) continue;
    const svcSpent = Number(spentByService[svc] || 0);
    lines.push(`  ${svc} cap: ${fmtUsd(svcSpent)} of ${fmtUsd(cap)} (${((svcSpent / Number(cap)) * 100).toFixed(1)}%)`);
  }
  const alerts = budget.alerts || [];
  if (alerts.length) {
    lines.push('⚠️ Budget alert: ' + alerts.map((a) =>
      `${a.scope || '?'} at ${a.pct_used ?? '?'}% (${fmtUsd(a.spent_usd)} of ${fmtUsd(a.budget_usd)})`).join('; '));
  }

  const days = data?.days || 30;
  lines.push('', `Last ${days} days (${data?.from || '?'} → ${data?.to || '?'})`);
  const requests = Math.trunc(Number(totals.requests) || 0);
  if (requests === 0) {
    lines.push('No requests recorded in this range.');
  } else {
    lines.push(
      `Requests: ${fmtInt(requests)} · ${fmtInt(totals.failed)} failed · ${fmtInt(totals.fallback_requests)} fallback`);
    const tokens = ['tokens_in', 'tokens_cache_read', 'tokens_cache_write', 'tokens_out']
      .reduce((acc, k) => acc + Math.trunc(Number(totals[k]) || 0), 0);
    lines.push(
      `Tokens: ${fmtCompact(tokens)} (${fmtCompact(totals.tokens_cache_read)} cache read · ${fmtCompact(totals.tokens_out)} out)`);
    lines.push(`Est. cost: ${fmtUsd(totals.cost_usd)}`);
    if (Number(totals.unpriced_requests) > 0) {
      lines.push(`Unpriced requests: ${fmtInt(totals.unpriced_requests)} (model not in the gateway price table)`);
    }
    const services = data?.by_service || [];
    if (services.length) {
      lines.push('', 'By service');
      for (const row of services.slice(0, 6)) {
        lines.push(`• ${row.service || '?'} — ${fmtInt(row.requests)} req · ${fmtUsd(row.cost_usd)}`);
      }
      if (services.length > 6) lines.push(`…and ${services.length - 6} more`);
    }
    const models = data?.by_model || [];
    if (models.length) {
      lines.push('', 'By model');
      for (const row of models.slice(0, 5)) {
        lines.push(`• ${row.provider || '?'} / ${row.model || '?'} — ${fmtInt(row.requests)} req · ${fmtUsd(row.cost_usd)}`);
      }
      if (models.length > 5) lines.push(`…and ${models.length - 5} more`);
    }
  }
  lines.push('', 'Metadata only; list-price estimates, not invoices.');
  return lines.join('\n');
}
