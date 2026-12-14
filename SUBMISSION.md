# Sentinel — Superteam submission text (AI Agents)

**Title:** Sentinel — An autonomous sentinel for Solana's long tail

**One-liner:** An autonomous agent that scans Solana long-tail pools every
60 seconds with live CoinGecko onchain data, decides ALERT / WATCH / IGNORE
under a transparent rule policy, and writes a sourced memo each cycle —
starting the moment the page opens, no click required.

**Description:**
New Solana pools launch every minute; some are liquidity traps, volume
mirages or exit rushes. Sentinel watches them so humans don't have to.
Autonomous mode is ON by default: a live agent console shows the
Scan → Evaluate → Decide → Memo → Log loop stage by stage, agent state
(SCANNING / DECIDING / AUTONOMOUS), last cycle, next-cycle countdown,
per-feed health and data source, with the last scan's
pools/ALERT/WATCH/IGNORE figures, decision mix, total reserve scanned,
median FDV÷reserve, highest-risk pool and R1–R5 tally up top.
Each cycle pulls trending + new pools from CoinGecko onchain data,
evaluates reserve vs FDV vs volume vs sell pressure, flags what changed
since the previous cycle (NEW / ESCALATED / COOLED), and publishes
filterable decision cards (risk meter, full metrics, Solscan verification
link), a memo citing endpoints, exact pool addresses, figures and
timestamp (copy/download), plus a live decision log and cycle history
that persist across visits and can be exported. Honest by design: a deterministic policy engine
(R1–R5, explained on the page), not LLM theatre — same data in, same
decision out, fully auditable in one unit-tested file. Read-only: no
trades, no keys, no wallet. Robust: request timeouts, backoff retries on
429, and graceful degradation with a visible warning if one feed fails.

**How CoinGecko API is used:**
CoinGecko onchain `GET /onchain/networks/solana/trending_pools` and
`GET /onchain/networks/solana/new_pools` feed every cycle: reserve_in_usd,
fdv_usd, volume_usd, price_change_percentage and buy/sell transaction
counts drive rules R1–R5 and every number in the memo. Same-origin
Cloudflare proxy keeps the API key server-side, with edge caching; without
a key it falls back to GeckoTerminal's public API (CoinGecko's onchain
dataset), and the UI/memo declare which source served each cycle.
Attribution "Data by CoinGecko API" in the footer, console and memos.

**How Solana is used:**
The agent monitors Solana mainnet pools exclusively — the long tail where
traps form — and cites pool addresses so every alert is verifiable onchain.

**Links:** DEMO_URL · REPO_URL · VIDEO_URL (fill before submitting)
