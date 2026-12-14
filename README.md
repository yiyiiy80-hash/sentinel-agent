# Sentinel — An autonomous sentinel for Solana's long tail

**AI Agents track · Superteam × CoinGecko Long Tail hackathon**

New Solana pools launch every minute. Some are liquidity traps (FDV 100x the
money in the pool), some are volume mirages (a day of trading churns the
whole reserve 100 times), some are exit rushes in progress. Nobody can
watch all of them. Sentinel does — on its own, every 60 seconds.

**Open the page and the agent is already working.** No click needed:
the first cycle runs on load and autonomous mode is ON by default, with a
live agent console up top: the Scan → Evaluate → Decide → Memo → Log loop
lighting up stage by stage, agent state, last cycle, next-cycle countdown
(with progress bar), per-feed health (trending/new, pools + latency, or the
failure), data source, the last scan's figures (pools scanned, ALERT, WATCH,
IGNORE) and a decision-mix bar. Below it, a cycle summary strip: total
reserve scanned, median FDV÷reserve, highest-risk pool, and the R1–R5 tally.

Every cycle the agent autonomously:
1. **Scans** Solana `trending_pools` + `new_pools` from CoinGecko onchain data.
2. **Evaluates** each pool against a transparent rule policy (R1–R5).
3. **Decides** ALERT / WATCH / IGNORE with the exact figures that fired, and
   flags what changed since the previous cycle (NEW / ▲ ESCALATED / ▼ COOLED).
4. **Writes a memo** citing endpoints, pool addresses, figures, timestamp,
   reserve/volume totals, median FDV÷reserve, rule tally and change counts.
   Copy it or download it as .txt.
5. **Logs** every actionable decision (time, pool, reasons, figures, change
   flag) and the cycle summary; both persist in `localStorage` across
   visits, with counts, a stacked-bar cycle history, log export and clear.

Decision cards are filterable (All / ALERT / WATCH / IGNORE + search) and show
a risk meter plus reserve, FDV, FDV÷reserve, volume÷reserve, 1h/24h price,
1h sell share and pool age, with a Solscan link to verify each pool onchain.

"Run agent now" triggers a cycle immediately; autonomous mode can be paused.

## Honest autonomy

No fake AI, no LLM theatre. Sentinel is a deterministic policy engine,
explained in plain language on the page itself:
- **R1 Liquidity trap** — FDV > 40x reserve on a thin pool (< $100k) → ALERT
- **R2 Volume mirage** — 24h volume > 25x reserve, reserve < $150k → ALERT
- **R3 Exit rush** — >62% sells in 1h while price falls >8%, reserve < $200k → ALERT
- **R4 New pool, real money** — <6h old with >$20k reserve, sane FDV → WATCH
- **R5 Momentum with depth** — >20% 1h move on >$50k reserve → WATCH

Same data in → same decision out, every decision explained in one line.
The whole policy is one small, unit-tested file (`assets/js/policy.js`).
Read-only by design: it never executes trades and never asks for keys or
wallet access. Watchdog output, not financial advice.

## Robustness

Per-request 12s timeout; retries with exponential backoff on 429/5xx/network
errors; if one feed fails the cycle degrades to the other and says so in the
UI and the memo; cycles never overlap; pool names are HTML-escaped before
rendering. Accessible basics: visible focus, aria-live status/log, decisions
always labelled in text (never colour-only), no horizontal overflow at 390px.

## Data source honesty

The Cloudflare worker proxies CoinGecko server-side. With a
`COINGECKO_API_KEY` secret it calls `api.coingecko.com`; otherwise it uses
GeckoTerminal's public API (CoinGecko's onchain dataset, same shape) so the
demo is live with zero secrets. The console and every memo state which
source served the cycle (`x-sentinel-source` header).

## Run locally

```bash
node tools/dev-server.mjs 8794   # http://localhost:8794
node tests/policy.test.mjs
```

## Deploy

```bash
npx wrangler pages deploy .
# optional: wrangler pages secret put COINGECKO_API_KEY
```

Data by CoinGecko API. Pools: Solana mainnet.
