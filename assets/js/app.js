// Sentinel front-end agent loop.
// Autonomous by default: first cycle on page load, then every 60s, with a
// live countdown. Decisions come from the deterministic policy in policy.js.
// Robustness: per-request timeout, retry with backoff on 429/5xx/network,
// and graceful degradation if only one of the two endpoints answers.
import { normalizePool, runCycle, memoFor, summarizeCycle, annotateChanges } from './policy.js';

const $ = (id) => document.getElementById(id);
const CYCLE_MS = 60_000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '$' + Math.round(n || 0).toLocaleString('en-US');
const compact = (n) => '$' + Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 }).format(n || 0);
const clock = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const ratio = (n) => (Number.isFinite(n) ? `${n.toFixed(n >= 100 ? 0 : 1)}×` : '∞×');
const age = (h) => (!Number.isFinite(h) ? '—' : h < 1 ? `${Math.max(1, Math.round(h * 60))}m` : h < 48 ? `${h.toFixed(1)}h` : `${(h / 24).toFixed(1)}d`);

function loadJSON(key, fallback) {
  try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v ?? fallback; }
  catch { return fallback; }
}
function saveJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: log stays in memory */ }
}

const state = {
  cycles: 0, auto: true, running: false,
  timer: null, countdown: null, nextAt: null, lastAt: null,
  filter: 'ALL', query: '', lastCycle: null, previous: null,
  // Persistent across visits: per-decision log + per-cycle history.
  log: loadJSON('sentinel-log-v2', []),
  history: loadJSON('sentinel-history-v1', []),
};

const SOURCE_LABELS = {
  'coingecko-api': 'CoinGecko API · keyed',
  'geckoterminal-public': 'GeckoTerminal public API · CoinGecko onchain dataset',
};
let lastSourceLabel = 'CoinGecko onchain';

function setStep(step) {
  const order = ['scan', 'evaluate', 'decide', 'memo', 'log'];
  document.querySelectorAll('#loopSteps li').forEach((li) => {
    const i = order.indexOf(li.dataset.step);
    const cur = order.indexOf(step);
    li.classList.toggle('on', step !== null && i === cur);
    li.classList.toggle('done', step !== null && i < cur);
  });
}

function setAgentState(label, detail) {
  $('badgeText').textContent = `AGENT ${label}`;
  $('sbState').textContent = label;
  $('pulseDot').className = 'pulse' + (label === 'SCANNING' || label === 'DECIDING' ? ' busy'
    : label === 'RETRYING' ? ' warn' : '');
  if (detail) $('nextRun').textContent = detail;
}

function setFeed(id, ok, meta) {
  const el = $(id);
  el.className = 'feed ' + (ok === null ? '' : ok ? 'ok' : 'bad');
  el.querySelector('.feed-meta').textContent = meta;
}

async function api(path) {
  // Timeout + retry with exponential backoff on 429 / 5xx / network errors.
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(`/api/${path}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(12_000),
      });
      const src = res.headers.get('x-sentinel-source');
      if (src && SOURCE_LABELS[src]) lastSourceLabel = SOURCE_LABELS[src];
      if (res.ok) return res.json();
      lastErr = new Error(`data error (${res.status})`);
      if (res.status !== 429 && res.status < 500) break; // 4xx won't heal by retrying
    } catch (e) {
      lastErr = e.name === 'TimeoutError' ? new Error('request timed out (12s)') : e;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * 2 ** attempt + Math.random() * 500));
  }
  throw lastErr || new Error('data unavailable');
}

async function scan() {
  const feeds = [
    ['trending', 'onchain/networks/solana/trending_pools?page=1', 'feedTrending'],
    ['new', 'onchain/networks/solana/new_pools?page=1', 'feedNew'],
  ];
  feeds.forEach(([, , id]) => setFeed(id, null, 'fetching…'));
  const settled = await Promise.allSettled(feeds.map(async ([, path]) => {
    const t0 = performance.now();
    const data = await api(path);
    return { data, ms: Math.round(performance.now() - t0) };
  }));
  const pools = [];
  const failed = [];
  settled.forEach((r, i) => {
    const [name, , id] = feeds[i];
    if (r.status === 'fulfilled') {
      const list = r.value.data.data || [];
      pools.push(...list.map((p) => normalizePool(p, name)));
      setFeed(id, true, `OK · ${list.length} pools · ${r.value.ms}ms`);
    } else {
      failed.push(`${name}_pools (${r.reason.message})`);
      setFeed(id, false, `unavailable — ${r.reason.message}`);
    }
  });
  if (!pools.length) throw new Error(`both feeds unavailable: ${failed.join('; ')}`);
  const seen = new Set();
  const unique = pools.filter((p) => p.address && !seen.has(p.address) && seen.add(p.address));
  return {
    pools: unique,
    degraded: failed.length ? `${failed.join('; ')} — decided on the remaining feed only` : null,
  };
}

function renderLog() {
  $('logMeta').textContent = state.log.length ? `${state.log.length} entries · saved in this browser` : '';
  $('log').innerHTML = state.log.length
    ? state.log.slice(0, 40).map((l) => `
      <div class="log-entry">
        <span class="log-time">${esc(l.time)}</span>
        <span class="tag ${esc(l.decision)}">${esc(l.decision)}</span>
        <span class="log-body"><b>${esc(l.name)}</b>${l.change && l.change !== 'same' ? ` <span class="change ${esc(l.change)}">${esc(l.change.toUpperCase())}</span>` : ''} — ${esc(l.why)}<br>
        <span class="log-figs">reserve ${esc(l.reserve)} · FDV ${esc(l.fdv)} · vol24 ${esc(l.vol)} · 1h ${esc(l.change1h)} · pool ${esc(l.address)}</span></span>
      </div>`).join('')
    : '<p class="dim">No decisions logged yet — the first cycle is running.</p>';
}

function renderHistory() {
  const total = state.history.length;
  const totals = state.history.reduce((t, h) => ({
    scanned: t.scanned + (h.scanned || 0), alerts: t.alerts + (h.alerts || 0),
  }), { scanned: 0, alerts: 0 });
  $('historyMeta').textContent = total
    ? `${total} cycle${total === 1 ? '' : 's'} remembered · ${totals.scanned.toLocaleString()} pools · ${totals.alerts} ALERTs total`
    : '';
  // Stacked mini-bars, oldest → newest (last 24 cycles).
  const bars = [...state.history].slice(0, 24).reverse();
  $('historyBars').innerHTML = bars.map((h) => {
    const t = Math.max(1, h.scanned || 0);
    const pct = (n) => Math.max(0, Math.min(100, (n / t) * 100));
    return `<span class="hbar" style="height:${Math.max(14, Math.min(52, t))}px" title="${esc(h.time)}">
      <i class="g" style="height:${pct(h.ignored)}%"></i><i class="w" style="height:${pct(h.watches)}%"></i><i class="a" style="height:${pct(h.alerts)}%"></i></span>`;
  }).join('');
  $('history').innerHTML = total
    ? state.history.slice(0, 12).map((h) => `
      <div class="log-entry"><span class="log-time">${esc(h.time)}</span>
      <span class="log-body">scanned <b>${h.scanned}</b> · <b>${h.alerts} ALERT</b> · <b>${h.watches} WATCH</b> · ${h.ignored} IGNORE${h.degraded ? ' · ⚠ degraded' : ''}</span></div>`).join('')
    : '<p class="dim">No previous cycles in this browser yet.</p>';
}

const CHANGE_LABEL = { new: 'NEW', escalated: '▲ ESCALATED', cooled: '▼ COOLED' };

function renderDecisions() {
  const cycle = state.lastCycle;
  if (!cycle) return;
  const order = { ALERT: 0, WATCH: 1, IGNORE: 2 };
  const q = state.query.trim().toLowerCase();
  const rows = [...cycle.evaluated]
    .filter((e) => state.filter === 'ALL' || e.decision === state.filter)
    .filter((e) => !q || e.name.toLowerCase().includes(q) || (e.address || '').toLowerCase().includes(q))
    .sort((a, b) => order[a.decision] - order[b.decision] || b.risk - a.risk);
  $('decisions').innerHTML = rows.length ? rows.map((e) => {
    const safeAddr = /^[A-Za-z0-9]+$/.test(e.address || '') ? e.address : '';
    return `
    <article class="dec ${e.decision}">
      <div class="head"><span class="name">${esc(e.name)} <span class="src">${esc(e.source)}</span></span>
      <span>${e.change && CHANGE_LABEL[e.change] ? `<span class="change ${esc(e.change)}">${CHANGE_LABEL[e.change]}${e.change !== 'new' && e.previousDecision ? ` · was ${esc(e.previousDecision)}` : ''}</span> ` : ''}<span class="tag ${e.decision}">${e.decision}</span></span></div>
      <div class="why">${e.reasons.map(esc).join('<br>')}</div>
      <div class="risk"><span>Risk ${e.risk}/100</span>
        <span class="risk-track"><span class="risk-fill" style="width:${e.risk}%"></span></span></div>
      <div class="metrics">
        <div><small>Reserve</small><b>${money(e.reserveUsd)}</b></div>
        <div><small>FDV</small><b>${money(e.fdvUsd)}</b></div>
        <div><small>FDV ÷ reserve</small><b>${ratio(e.fdvPerReserve)}</b></div>
        <div><small>Vol24 ÷ reserve</small><b>${ratio(e.volPerReserve)}</b></div>
        <div><small>Vol 24h</small><b>${money(e.volume24hUsd)}</b></div>
        <div><small>Price 1h / 24h</small><b>${e.change1h.toFixed(1)}% / ${e.change24h.toFixed(1)}%</b></div>
        <div><small>Sells 1h</small><b>${Math.round((e.sellPressure ?? 0.5) * 100)}% (${e.sells1h}/${e.buys1h + e.sells1h})</b></div>
        <div><small>Pool age</small><b>${age(e.ageHours)}</b></div>
      </div>
      <div class="meta"><span>pool ${esc(e.address)}</span>
      ${safeAddr ? `<a href="https://solscan.io/account/${encodeURIComponent(safeAddr)}" target="_blank" rel="noopener noreferrer">Verify on Solscan ↗</a>` : ''}</div>
    </article>`;
  }).join('')
    : `<p class="dim">No ${state.filter === 'ALL' ? '' : state.filter + ' '}pools match${q ? ` “${esc(state.query)}”` : ''} in the last cycle. The agent keeps scanning every 60s.</p>`;
}

function render(cycle, degraded, changes) {
  const sum = summarizeCycle(cycle);
  $('statScanned').textContent = cycle.scanned;
  $('statAlerts').textContent = cycle.alerts.length;
  $('statWatches').textContent = cycle.watches.length;
  $('statIgnored').textContent = cycle.ignored;
  $('statCycles').textContent = state.cycles;
  $('sbLast').textContent = clock(new Date(cycle.at));
  $('sbSource').textContent = lastSourceLabel;
  $('decisionsMeta').textContent =
    `${cycle.scanned} pools · ${cycle.alerts.length} ALERT · ${cycle.watches.length} WATCH · ${cycle.ignored} IGNORE`;
  const pct = (n) => (cycle.scanned ? (n / cycle.scanned) * 100 : 0);
  document.querySelector('.mix-alert').style.width = pct(cycle.alerts.length) + '%';
  document.querySelector('.mix-watch').style.width = pct(cycle.watches.length) + '%';
  document.querySelector('.mix-ignore').style.width = pct(cycle.ignored) + '%';
  $('mixBar').setAttribute('aria-label',
    `Last cycle: ${cycle.alerts.length} ALERT, ${cycle.watches.length} WATCH, ${cycle.ignored} IGNORE of ${cycle.scanned} pools`);
  $('mixLegend').textContent =
    `${cycle.alerts.length} ALERT · ${cycle.watches.length} WATCH · ${cycle.ignored} IGNORE — of ${cycle.scanned} pools (${sum.bySource.trending} trending + ${sum.bySource.new} new)`;
  $('sumReserve').textContent = compact(sum.totalReserveUsd);
  $('sumMedian').textContent = sum.medianFdvPerReserve === null ? '–' : ratio(sum.medianFdvPerReserve);
  $('sumTop').textContent = sum.topRisk ? `${sum.topRisk.name}` : '–';
  $('sumTopMeta').textContent = sum.topRisk ? `risk ${sum.topRisk.risk}/100 · ${sum.topRisk.decision}` : 'waiting for first scan';
  $('sumRules').textContent = `${sum.rulesFired} fired`;
  $('sumRulesMeta').textContent = Object.entries(sum.ruleCounts).map(([k, v]) => `${k}×${v}`).join(' · ');
  if (changes) {
    $('changeNote').textContent =
      `Since the previous cycle: ${changes.new} new pool(s), ${changes.escalated} escalation(s), ${changes.cooled} cooled down. NEW / ESCALATED / COOLED flags are on the cards.`;
  }
  renderDecisions();
  $('memo').textContent = memoFor(cycle, { degraded, sourceLabel: lastSourceLabel, changes });
  renderLog();
  renderHistory();
}

async function cycle() {
  if (state.running) return; // never overlap cycles
  state.running = true;
  $('runBtn').disabled = true;
  $('status').textContent = '';
  $('countdownBar').style.width = '100%';
  setStep('scan');
  setAgentState('SCANNING', 'scanning Solana trending + new pools…');
  try {
    const { pools, degraded } = await scan();
    setStep('evaluate');
    setAgentState('DECIDING', `evaluating ${pools.length} pools against rules R1–R5…`);
    const raw = runCycle(pools);
    const evaluated = annotateChanges(raw.evaluated, state.previous);
    const result = {
      ...raw, evaluated,
      alerts: evaluated.filter((e) => e.decision === 'ALERT'),
      watches: evaluated.filter((e) => e.decision === 'WATCH'),
    };
    const changes = state.previous ? {
      new: evaluated.filter((e) => e.change === 'new').length,
      escalated: evaluated.filter((e) => e.change === 'escalated').length,
      cooled: evaluated.filter((e) => e.change === 'cooled').length,
    } : null;
    state.previous = Object.fromEntries(evaluated.map((e) => [e.address, e.decision]));
    state.lastCycle = result;
    state.cycles++;
    state.lastAt = new Date(result.at);
    setStep('decide');
    // Log every actionable decision with time, reasons and figures.
    const time = clock(state.lastAt);
    const fresh = [...result.alerts, ...result.watches].map((e) => ({
      time, decision: e.decision, name: e.name, why: e.reasons.join(' '),
      reserve: money(e.reserveUsd), fdv: money(e.fdvUsd), vol: money(e.volume24hUsd),
      change1h: `${e.change1h.toFixed(1)}%`, address: e.address, change: e.change,
    }));
    state.log = [...fresh, ...state.log].slice(0, 120);
    state.history.unshift({
      time: `${state.lastAt.toLocaleDateString()} ${time}`, scanned: result.scanned,
      alerts: result.alerts.length, watches: result.watches.length,
      ignored: result.ignored, degraded: Boolean(degraded),
    });
    state.history = state.history.slice(0, 60);
    saveJSON('sentinel-log-v2', state.log);
    saveJSON('sentinel-history-v1', state.history);
    setStep('memo');
    render(result, degraded, changes);
    setStep('log');
    if (degraded) $('status').textContent = `⚠ Partial data: ${degraded}. Decisions above use what answered.`;
    setAgentState(state.auto ? 'AUTONOMOUS' : 'IDLE');
    setTimeout(() => { if (!state.running) setStep(null); }, 1600);
  } catch (e) {
    $('status').textContent = `⚠ Cycle failed (${e.message}). The agent keeps its schedule and retries next cycle — no action needed.`;
    setAgentState('RETRYING');
    setStep(null);
  } finally {
    state.running = false;
    $('runBtn').disabled = false;
    scheduleNext();
  }
}

function scheduleNext() {
  clearInterval(state.timer);
  clearInterval(state.countdown);
  if (!state.auto) {
    $('sbNext').textContent = 'paused';
    $('nextRun').textContent = 'autonomous mode paused — press ▶ or resume';
    $('countdownBar').style.width = '0%';
    return;
  }
  state.nextAt = Date.now() + CYCLE_MS;
  const tick = () => {
    const left = Math.max(0, state.nextAt - Date.now());
    const s = Math.round(left / 1000);
    $('sbNext').textContent = state.running ? 'running…' : `in ${s}s`;
    $('countdownBar').style.width = `${(left / CYCLE_MS) * 100}%`;
    if (!state.running) $('nextRun').textContent = `next autonomous cycle in ${s}s · last cycle ${state.lastAt ? clock(state.lastAt) : '—'}`;
  };
  tick();
  state.countdown = setInterval(tick, 500);
  state.timer = setInterval(() => { if (!state.running) cycle(); }, CYCLE_MS);
}

function setAuto(on) {
  state.auto = on;
  $('autoBtn').textContent = on ? '⏸ Pause autonomous mode' : '▶ Resume autonomous mode (60s cycles)';
  $('autoBtn').setAttribute('aria-pressed', String(on));
  setAgentState(state.running ? 'SCANNING' : on ? 'AUTONOMOUS' : 'IDLE');
  scheduleNext();
}

function download(name, text) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

$('runBtn').addEventListener('click', cycle);
$('autoBtn').addEventListener('click', () => setAuto(!state.auto));
document.querySelectorAll('.chip[data-filter]').forEach((chip) => {
  chip.addEventListener('click', () => {
    state.filter = chip.dataset.filter;
    document.querySelectorAll('.chip[data-filter]').forEach((c) => {
      c.classList.toggle('is-on', c === chip);
      c.setAttribute('aria-pressed', String(c === chip));
    });
    renderDecisions();
  });
});
$('searchBox').addEventListener('input', (e) => { state.query = e.target.value; renderDecisions(); });
$('copyMemo').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('memo').textContent);
    $('copyMemo').textContent = 'Copied ✓';
  } catch { $('copyMemo').textContent = 'Select + copy'; }
  setTimeout(() => { $('copyMemo').textContent = 'Copy'; }, 1800);
});
$('downloadMemo').addEventListener('click', () =>
  download(`sentinel-memo-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.txt`, $('memo').textContent));
$('exportLog').addEventListener('click', () => {
  const lines = state.log.map((l) =>
    `[${l.time}] ${l.decision}${l.change && l.change !== 'same' ? ` (${l.change.toUpperCase()})` : ''} ${l.name} — ${l.why} | reserve ${l.reserve} · FDV ${l.fdv} · vol24 ${l.vol} · 1h ${l.change1h} · pool ${l.address}`);
  download('sentinel-decision-log.txt',
    `SENTINEL DECISION LOG · exported ${new Date().toISOString()}\nData by CoinGecko API. Watchdog output, not financial advice.\n\n${lines.join('\n') || '(empty)'}\n`);
});
$('clearLog').addEventListener('click', () => {
  state.log = []; state.history = [];
  saveJSON('sentinel-log-v2', state.log);
  saveJSON('sentinel-history-v1', state.history);
  renderLog(); renderHistory();
});

// Show what the agent remembers from previous visits, then start working:
// first cycle immediately, autonomous 60s loop after that. Judges click nothing.
renderLog();
renderHistory();
cycle();
