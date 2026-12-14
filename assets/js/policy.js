// Sentinel policy: transparent, deterministic rules over live CoinGecko
// onchain pool data. No black box, no fake AI: every decision names the
// rule that fired and the exact figures behind it. The agent loop is
// scan -> evaluate -> decide (ALERT / WATCH / IGNORE) -> memo + log.

export function normalizePool(raw, source) {
  const a = raw.attributes || {};
  return {
    source, // 'trending' | 'new'
    address: a.address,
    name: a.name || 'unknown pool',
    priceUsd: parseFloat(a.base_token_price_usd) || 0,
    reserveUsd: parseFloat(a.reserve_in_usd) || 0,
    fdvUsd: parseFloat(a.fdv_usd) || 0,
    volume24hUsd: parseFloat(a.volume_usd?.h24) || 0,
    change1h: parseFloat(a.price_change_percentage?.h1) || 0,
    change24h: parseFloat(a.price_change_percentage?.h24) || 0,
    buys1h: a.transactions?.h1?.buys || 0,
    sells1h: a.transactions?.h1?.sells || 0,
    createdAt: a.pool_created_at || null,
  };
}

export function evaluatePool(p, now = Date.now()) {
  const reasons = [];
  let decision = 'IGNORE';
  const fdvPerReserve = p.reserveUsd > 0 ? p.fdvUsd / p.reserveUsd : Infinity;
  const volPerReserve = p.reserveUsd > 0 ? p.volume24hUsd / p.reserveUsd : 0;
  const ageHours = p.createdAt ? (now - Date.parse(p.createdAt)) / 3.6e6 : Infinity;
  const sellPressure = p.buys1h + p.sells1h > 0 ? p.sells1h / (p.buys1h + p.sells1h) : 0.5;

  // R1 LIQUIDITY TRAP: paper FDV dwarfs the money actually in the pool.
  if (fdvPerReserve > 40 && p.reserveUsd < 100_000) {
    decision = 'ALERT';
    reasons.push(`R1 liquidity trap: FDV is ${fdvPerReserve.toFixed(0)}x pool reserve ($${fmt(p.fdvUsd)} vs $${fmt(p.reserveUsd)})`);
  }
  // R2 VOLUME MIRAGE: a day of volume churns the whole reserve many times.
  if (volPerReserve > 25 && p.reserveUsd < 150_000) {
    decision = 'ALERT';
    reasons.push(`R2 volume mirage: 24h volume is ${volPerReserve.toFixed(0)}x reserve — churn, not depth`);
  }
  // R3 EXIT RUSH: sellers dominate the last hour while price falls.
  if (sellPressure > 0.62 && p.change1h < -8 && p.reserveUsd < 200_000) {
    decision = 'ALERT';
    reasons.push(`R3 exit rush: ${(sellPressure * 100).toFixed(0)}% sells in 1h, price ${p.change1h.toFixed(1)}%`);
  }
  if (decision !== 'ALERT') {
    // R4 NEW POOL, REAL MONEY: young pool that already attracted reserve.
    if (ageHours < 6 && p.reserveUsd > 20_000 && fdvPerReserve < 25) {
      decision = 'WATCH';
      reasons.push(`R4 new pool with real reserve: ${ageHours.toFixed(1)}h old, $${fmt(p.reserveUsd)} reserve`);
    }
    // R5 MOMENTUM WITH DEPTH: strong move backed by actual liquidity.
    if (Math.abs(p.change1h) > 20 && p.reserveUsd > 50_000) {
      decision = 'WATCH';
      reasons.push(`R5 momentum with depth: ${p.change1h.toFixed(1)}% in 1h on $${fmt(p.reserveUsd)} reserve`);
    }
  }
  if (!reasons.length) {
    reasons.push(p.reserveUsd >= 200_000 && fdvPerReserve < 10
      ? 'healthy depth: reserve backs the valuation'
      : 'no rule fired: nothing actionable this cycle');
  }
  const risk = Math.min(100, Math.round(
    Math.min(45, fdvPerReserve) + Math.min(30, volPerReserve) + Math.max(0, (sellPressure - 0.5) * 60)
  ));
  return { ...p, decision, reasons, risk, fdvPerReserve, volPerReserve, ageHours, sellPressure };
}

export function runCycle(pools, now = Date.now()) {
  const evaluated = pools.map((p) => evaluatePool(p, now));
  const alerts = evaluated.filter((e) => e.decision === 'ALERT');
  const watches = evaluated.filter((e) => e.decision === 'WATCH');
  return {
    at: new Date(now).toISOString(),
    scanned: evaluated.length,
    alerts, watches,
    ignored: evaluated.length - alerts.length - watches.length,
    evaluated,
  };
}


// Aggregate figures for the console summary + memo. Pure and unit-tested.
export function summarizeCycle(cycle) {
  const ev = cycle.evaluated || [];
  const finite = ev.map((e) => e.fdvPerReserve).filter(Number.isFinite).sort((a, b) => a - b);
  const median = finite.length
    ? (finite.length % 2 ? finite[(finite.length - 1) / 2]
       : (finite[finite.length / 2 - 1] + finite[finite.length / 2]) / 2)
    : null;
  const ruleCounts = { R1: 0, R2: 0, R3: 0, R4: 0, R5: 0 };
  for (const e of ev) for (const r of e.reasons) {
    const m = r.match(/^(R[1-5])\b/); if (m) ruleCounts[m[1]]++;
  }
  const top = ev.length ? [...ev].sort((a, b) => b.risk - a.risk)[0] : null;
  return {
    totalReserveUsd: ev.reduce((t, e) => t + (e.reserveUsd || 0), 0),
    totalVolume24hUsd: ev.reduce((t, e) => t + (e.volume24hUsd || 0), 0),
    medianFdvPerReserve: median,
    ruleCounts,
    rulesFired: Object.values(ruleCounts).reduce((t, n) => t + n, 0),
    topRisk: top ? { name: top.name, risk: top.risk, decision: top.decision, address: top.address } : null,
    bySource: {
      trending: ev.filter((e) => e.source === 'trending').length,
      new: ev.filter((e) => e.source === 'new').length,
    },
  };
}

const RANK = { IGNORE: 0, WATCH: 1, ALERT: 2 };
// Flag what changed vs. the previous cycle. `previous` is {address: decision}
// or null on the first cycle (no flags — everything would be "new").
export function annotateChanges(evaluated, previous) {
  return evaluated.map((e) => {
    if (!previous) return { ...e, change: null };
    const before = previous[e.address];
    const change = before === undefined ? 'new'
      : RANK[e.decision] > RANK[before] ? 'escalated'
      : RANK[e.decision] < RANK[before] ? 'cooled' : 'same';
    return { ...e, change, previousDecision: before ?? null };
  });
}

export function memoFor(cycle, meta = {}) {
  const sources = meta.sources?.length ? meta.sources : [
    'GET /onchain/networks/solana/trending_pools',
    'GET /onchain/networks/solana/new_pools',
  ];
  const lines = [
    `SENTINEL MEMO · ${cycle.at}`,
    `Scanned ${cycle.scanned} Solana long-tail pools (CoinGecko onchain: trending + new).`,
    `Decisions: ${cycle.alerts.length} ALERT · ${cycle.watches.length} WATCH · ${cycle.ignored} IGNORE.`,
    `Sources: ${sources.join('  ·  ')}${meta.sourceLabel ? `  [served by: ${meta.sourceLabel}]` : ''}`,
  ];
  const sum = summarizeCycle(cycle);
  lines.push(`Reserve scanned: $${fmt(sum.totalReserveUsd)} across ${sum.bySource.trending} trending + ${sum.bySource.new} new pools · 24h volume $${fmt(sum.totalVolume24hUsd)}.`);
  if (sum.medianFdvPerReserve !== null) lines.push(`Median FDV/reserve: ${sum.medianFdvPerReserve.toFixed(1)}x (paper value vs. money in pool).`);
  lines.push(`Rules fired: ${Object.entries(sum.ruleCounts).map(([k, v]) => `${k}×${v}`).join(' · ')}.`);
  if (sum.topRisk) lines.push(`Highest risk: ${sum.topRisk.name} — ${sum.topRisk.risk}/100 (${sum.topRisk.decision}).`);
  if (meta.changes) lines.push(`Since last cycle: ${meta.changes.new} new pool(s), ${meta.changes.escalated} escalation(s), ${meta.changes.cooled} cooled down.`);
  if (meta.degraded) lines.push(`⚠ Degraded cycle: ${meta.degraded}`);
  for (const a of cycle.alerts.slice(0, 5)) {
    lines.push(`\n🚨 ALERT ${a.name} — risk ${a.risk}/100`);
    for (const r of a.reasons) lines.push(`   ${r}`);
    lines.push(`   pool ${a.address} · price $${a.priceUsd} · reserve $${fmt(a.reserveUsd)} · vol24 $${fmt(a.volume24hUsd)}`);
  }
  for (const w of cycle.watches.slice(0, 5)) {
    lines.push(`\n👀 WATCH ${w.name} — risk ${w.risk}/100`);
    for (const r of w.reasons) lines.push(`   ${r}`);
    lines.push(`   pool ${w.address} · reserve $${fmt(w.reserveUsd)} · 1h ${w.change1h.toFixed(1)}%`);
  }
  if (!cycle.alerts.length && !cycle.watches.length) {
    lines.push('\nNo ALERT or WATCH this cycle — every scanned pool was IGNORE (no rule fired).');
  }
  lines.push('\nPolicy: transparent rules R1–R5, deterministic engine — not an LLM, no trades executed.');
  lines.push('Data by CoinGecko API. Watchdog output, not financial advice.');
  return lines.join('\n');
}

function fmt(n) { return Math.round(n).toLocaleString('en-US'); }
