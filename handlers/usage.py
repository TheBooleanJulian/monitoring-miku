"""
/usage [days] — token and cost summary from the tbj-llm gateway (owner only).

Defaults to the last 30 UTC days; pass 7, 14, 90 etc. to change the range
(the gateway clamps to 1-90). Plain text, no parse mode, so model names and
dollar amounts need no escaping.
"""

import logging

from telegram import Update
from telegram.ext import ContextTypes

from services.llm_usage import UsageError, fetch_summary

log = logging.getLogger(__name__)

MAX_RANGE_DAYS = 90
DEFAULT_RANGE_DAYS = 30
MAX_SERVICES = 6
MAX_MODELS = 5
_TG_LIMIT = 3900


def _fmt_usd(value) -> str:
    try:
        v = float(value)
    except (TypeError, ValueError):
        return "—"
    if v == 0:
        return "$0.00"
    if v < 0.0001:
        return "<$0.0001"
    if v < 1:
        # 4 decimals, trailing zeros trimmed, at least 2 decimals ($0.50, $0.5079)
        s = f"{v:.4f}".rstrip("0")
        if len(s.split(".")[1]) < 2:
            s = f"{v:.2f}"
        return f"${s}"
    if v < 100:
        return f"${v:.2f}"
    return f"${v:,.2f}"


def _fmt_compact(value) -> str:
    try:
        v = int(value or 0)
    except (TypeError, ValueError):
        return "0"
    if v >= 1_000_000_000:
        return f"{v / 1e9:.0f}B"
    if v >= 10_000_000:
        return f"{v / 1e6:.0f}M"
    if v >= 1_000_000:
        return f"{v / 1e6:.1f}M"
    if v >= 10_000:
        return f"{v / 1e3:.0f}K"
    if v >= 1_000:
        return f"{v / 1e3:.1f}K"
    return str(v)


def _fmt_int(value) -> str:
    try:
        return f"{int(value or 0):,}"
    except (TypeError, ValueError):
        return "0"


def _parse_days(args: list[str]) -> int:
    if args:
        try:
            n = int(args[0])
            if 1 <= n <= MAX_RANGE_DAYS:
                return n
        except ValueError:
            pass
    return DEFAULT_RANGE_DAYS


def format_summary(data: dict) -> str:
    """Render a /v1/usage/summary response as a compact Telegram message."""
    data = data or {}
    month = data.get("month") or {}
    budget = data.get("budget") or {}
    totals = data.get("totals") or {}

    lines = ["📊 tbj-llm usage", ""]

    # ── month to date + budgets ──────────────────────────────────────────────
    month_key = month.get("month") or budget.get("month") or "this month"
    spent = budget.get("spent_usd", 0)
    lines.append(f"Month to date ({month_key})")
    lines.append(f"Spend: {_fmt_usd(spent)}")
    default_cap = budget.get("default_usd")
    if default_cap:
        pct = (float(spent or 0) / float(default_cap)) * 100
        lines.append(f"Budget: {_fmt_usd(default_cap)} — {pct:.1f}% used")
    else:
        lines.append("Budget: none set")
    spent_by_service = budget.get("spent_by_service") or {}
    for svc, cap in sorted((budget.get("services") or {}).items()):
        if not cap:
            continue
        svc_spent = float(spent_by_service.get(svc) or 0)
        svc_pct = (svc_spent / float(cap)) * 100
        lines.append(f"  {svc} cap: {_fmt_usd(svc_spent)} of {_fmt_usd(cap)} ({svc_pct:.1f}%)")
    alerts = budget.get("alerts") or []
    if alerts:
        parts = [
            f"{a.get('scope', '?')} at {a.get('pct_used', '?')}% "
            f"({_fmt_usd(a.get('spent_usd'))} of {_fmt_usd(a.get('budget_usd'))})"
            for a in alerts
        ]
        lines.append("⚠️ Budget alert: " + "; ".join(parts))

    # ── selected range ───────────────────────────────────────────────────────
    days = data.get("days") or DEFAULT_RANGE_DAYS
    lines += ["", f"Last {days} days ({data.get('from', '?')} → {data.get('to', '?')})"]
    requests = int(totals.get("requests") or 0)
    if requests == 0:
        lines.append("No requests recorded in this range.")
    else:
        lines.append(
            f"Requests: {_fmt_int(requests)} · {_fmt_int(totals.get('failed'))} failed · "
            f"{_fmt_int(totals.get('fallback_requests'))} fallback"
        )
        tokens = sum(
            int(totals.get(k) or 0)
            for k in ("tokens_in", "tokens_cache_read", "tokens_cache_write", "tokens_out")
        )
        lines.append(
            f"Tokens: {_fmt_compact(tokens)} ({_fmt_compact(totals.get('tokens_cache_read'))} cache read · "
            f"{_fmt_compact(totals.get('tokens_out'))} out)"
        )
        lines.append(f"Est. cost: {_fmt_usd(totals.get('cost_usd'))}")
        unpriced = int(totals.get("unpriced_requests") or 0)
        if unpriced:
            lines.append(f"Unpriced requests: {_fmt_int(unpriced)} (model not in the gateway price table)")

        services = data.get("by_service") or []
        if services:
            lines += ["", "By service"]
            for row in services[:MAX_SERVICES]:
                lines.append(
                    f"• {row.get('service', '?')} — {_fmt_int(row.get('requests'))} req · "
                    f"{_fmt_usd(row.get('cost_usd'))}"
                )
            if len(services) > MAX_SERVICES:
                lines.append(f"…and {len(services) - MAX_SERVICES} more")

        models = data.get("by_model") or []
        if models:
            lines += ["", "By model"]
            for row in models[:MAX_MODELS]:
                lines.append(
                    f"• {row.get('provider', '?')} / {row.get('model', '?')} — "
                    f"{_fmt_int(row.get('requests'))} req · {_fmt_usd(row.get('cost_usd'))}"
                )
            if len(models) > MAX_MODELS:
                lines.append(f"…and {len(models) - MAX_MODELS} more")

    lines += ["", "Metadata only; list-price estimates, not invoices."]
    return "\n".join(lines)


async def usage_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    days = _parse_days(context.args or [])
    try:
        data = await fetch_summary(days)
    except UsageError as e:
        await update.message.reply_text(f"❌ Usage unavailable: {e}")
        return
    except Exception:
        log.exception("[usage] unexpected failure fetching tbj-llm usage")
        await update.message.reply_text("❌ Usage unavailable: unexpected error (check bot logs).")
        return
    await update.message.reply_text(format_summary(data)[:_TG_LIMIT])
