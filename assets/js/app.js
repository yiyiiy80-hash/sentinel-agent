// Sentinel front-end agent loop.
// Autonomous by default: first cycle on page load, then every 60s, with a
// live countdown. Decisions come from the deterministic policy in policy.js.
// Robustness: per-request timeout, retry with backoff on 429/5xx/network,
// and graceful degradation if only one of the two endpoints answers.
import { normalizePool, runCycle, memoFor } from './policy.js';

const $ = (id) => document.getElementById(id);
const CYCLE_MS = 60_000;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (n) => '$' + Math.round(n || 0).toLocaleString('en-US');
const clock = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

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
  // Persistent across visits: per-decision log + per-cycle history.
  log: loadJSON('sentinel-log-v2', []),
  history: loadJSON('sentinel-history-v1', []),
};

const SOURCE_LABELS = {
  'coingecko-api': 'CoinGecko API (keyed)',
  'geckoterminal-public': 'GeckoTerminal public API (CoinGecko onchain dataset)',
};
let lastSourceLabel = 'CoinGecko onchain';

function setAgentState(label, detail) {
  $('badgeText').textContent = `AGENT ${label}`;
  $('sbState').textContent = label;
  $('pulseDot').className = 'pulse' + (label === 'SCANNING' || label === 'DECIDING' ? ' busy'
    : label === 'RETRYING' ? ' warn' : '');
  if (detail) $('nextRun').textContent = detail;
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
    ['trending', 'onchain/networks/solana/trending_pools?page=1'],
    ['new', 'onchain/networks/solana/new_pools?page=1'],
  ];
  const settled = await Promise.allSettled(feeds.map(([, path]) => api(path)));
  const pools = [];
  const failed = [];
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') pools.push(...(r.value.data || []).map((p) => normalizePool(p, feeds[i][0])));
    else failed.push(`${feeds[i][0]}_pools (${r.reason.message})`);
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
        <span class="log-body"><b>${esc(l.name)}</b> — ${esc(l.why)}<br>
        <span class="log-figs">reserve ${esc(l.reserve)} · FDV ${esc(l.fdv)} · vol24 ${esc(l.vol)} · 1h ${esc(l.change1h)} · pool ${esc(l.address)}</span></span>
      </div>`).join('')
    : '<p class="dim">No decisions logged yet — the first cycle is running.</p>';
}

function renderHistory() {
  const total = state.history.length;
  $('historyMeta').textContent = total ? `${total} cycle${total === 1 ? '' : 's'} remembered` : '';
  $('history').innerHTML = total
    ? state.history.slice(0, 12).map((h) => `
      <div class="log-entry"><span class="log-time">${esc(h.time)}</span>
      <span class="log-body">scanned <b>${h.scanned}</b> · <b>${h.alerts} ALERT</b> · <b>${h.watches} WATCH</b> · ${h.ignored} IGNORE${h.degraded ? ' · ⚠ degraded' : ''}</span></div>`).join('')
    : '<p class="dim">No previous cycles in this browser yet.</p>';
}

function render(cycle, degraded) {
  $('statScanned').textContent = cycle.scanned;
  $('statAlerts').textContent = cycle.alerts.length;
  $('statWatches').textContent = cycle.watches.length;
  $('statIgnored').textContent = cycle.ignored;
  $('statCycles').textContent = state.cycles;
  $('sbLast').textContent = clock(new Date(cycle.at));
  $('sbSource').textContent = lastSourceLabel;
  $('decisionsMeta').textContent =
    `${cycle.scanned} pools · ${cycle.alerts.length} ALERT · ${cycle.watches.length} WATCH · ${cycle.ignored} IGNORE`;
  const order = { ALERT: 0, WATCH: 1, IGNORE: 2 };
  const rows = [...cycle.evaluated].sort((a, b) => order[a.decision] - order[b.decision] || b.risk - a.risk);
  $('decisions').innerHTML = rows.map((e) => `
    <article class="dec ${e.decision}">
      <div class="head"><span class="name">${esc(e.name)}</span>
      <span class="tag ${e.decision}">${e.decision} · risk ${e.risk}/100</span></div>
      <div class="why">${e.reasons.map(esc).join('<br>')}</div>
      <div class="meta">${esc(e.source)} pool ${esc(e.address)}<br>
      reserve ${money(e.reserveUsd)} · FDV ${money(e.fdvUsd)} ·
      vol24 ${money(e.volume24hUsd)} · 1h ${e.change1h.toFixed(1)}%</div>
    </article>`).join('');
  $('memo').textContent = memoFor(cycle, { degraded, sourceLabel: lastSourceLabel });
  renderLog();
  renderHistory();
}

async function cycle() {
  if (state.running) return; // never overlap cycles
  state.running = true;
  $('runBtn').disabled = true;
  $('status').textContent = '';
  setAgentState('SCANNING', 'scanning Solana trending + new pools…');
  try {
    const { pools, degraded } = await scan();
    setAgentState('DECIDING', `evaluating ${pools.length} pools against rules R1–R5…`);
    const result = runCycle(pools);
    state.cycles++;
    state.lastAt = new Date(result.at);
    // Log every actionable decision with time, reasons and figures.
    const time = clock(state.lastAt);
    const fresh = [...result.alerts, ...result.watches].map((e) => ({
      time, decision: e.decision, name: e.name, why: e.reasons.join(' '),
      reserve: money(e.reserveUsd), fdv: money(e.fdvUsd), vol: money(e.volume24hUsd),
      change1h: `${e.change1h.toFixed(1)}%`, address: e.address,
    }));
    state.log = [...fresh, ...state.log];
    state.log = state.log.slice(0, 120);
    state.history.unshift({
      time: `${state.lastAt.toLocaleDateString()} ${time}`, scanned: result.scanned,
      alerts: result.alerts.length, watches: result.watches.length,
      ignored: result.ignored, degraded: Boolean(degraded),
    });
    state.history = state.history.slice(0, 60);
    saveJSON('sentinel-log-v2', state.log);
    saveJSON('sentinel-history-v1', state.history);
    render(result, degraded);
    if (degraded) $('status').textContent = `⚠ Partial data: ${degraded}. Decisions above use what answered.`;
    setAgentState(state.auto ? 'AUTONOMOUS' : 'IDLE');
  } catch (e) {
    $('status').textContent = `⚠ Cycle failed (${e.message}). The agent keeps its schedule and retries next cycle — no action needed.`;
    setAgentState('RETRYING');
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
    return;
  }
  state.nextAt = Date.now() + CYCLE_MS;
  const tick = () => {
    const s = Math.max(0, Math.round((state.nextAt - Date.now()) / 1000));
    $('sbNext').textContent = state.running ? 'running…' : `in ${s}s`;
    if (!state.running) $('nextRun').textContent = `next autonomous cycle in ${s}s`;
  };
  tick();
  state.countdown = setInterval(tick, 500);
  state.timer = setInterval(() => { if (!state.running) cycle(); }, CYCLE_MS);
}

function setAuto(on) {
  state.auto = on;
  $('autoBtn').textContent = on ? '⏸ Pause autonomous mode' : '▶ Resume autonomous mode (60s cycles)';
  $('autoBtn').setAttribute('aria-pressed', String(on));
  if (on) { setAgentState(state.running ? 'SCANNING' : 'AUTONOMOUS'); scheduleNext(); }
  else { setAgentState(state.running ? 'SCANNING' : 'IDLE'); scheduleNext(); }
}

$('runBtn').addEventListener('click', cycle);
$('autoBtn').addEventListener('click', () => setAuto(!state.auto));
$('copyMemo').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText($('memo').textContent);
    $('copyMemo').textContent = 'Copied ✓';
  } catch { $('copyMemo').textContent = 'Select + copy'; }
  setTimeout(() => { $('copyMemo').textContent = 'Copy'; }, 1800);
});

// Show what the agent remembers from previous visits, then start working:
// first cycle immediately, autonomous 60s loop after that. Judges click nothing.
renderLog();
renderHistory();
cycle();
