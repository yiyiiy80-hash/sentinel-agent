import assert from 'node:assert';
import { evaluatePool, runCycle, memoFor, normalizePool } from '../assets/js/policy.js';

const base = { source:'trending', address:'X', name:'T / SOL', priceUsd:1,
  reserveUsd:500_000, fdvUsd:2_000_000, volume24hUsd:300_000,
  change1h:2, change24h:5, buys1h:100, sells1h:90,
  createdAt:new Date(Date.now()-72*3.6e6).toISOString() };

assert.strictEqual(evaluatePool(base).decision, 'IGNORE'); // healthy
const trap = evaluatePool({ ...base, reserveUsd:20_000, fdvUsd:2_000_000, volume24hUsd:50_000 });
assert.strictEqual(trap.decision, 'ALERT'); assert.ok(trap.reasons[0].includes('R1'));
const mirage = evaluatePool({ ...base, reserveUsd:30_000, fdvUsd:300_000, volume24hUsd:2_000_000 });
assert.strictEqual(mirage.decision, 'ALERT'); assert.ok(mirage.reasons.some(r=>r.includes('R2')));
const rush = evaluatePool({ ...base, reserveUsd:80_000, fdvUsd:800_000, buys1h:20, sells1h:80, change1h:-15 });
assert.strictEqual(rush.decision, 'ALERT'); assert.ok(rush.reasons.some(r=>r.includes('R3')));
const fresh = evaluatePool({ ...base, reserveUsd:60_000, fdvUsd:600_000, volume24hUsd:100_000,
  createdAt:new Date(Date.now()-1*3.6e6).toISOString() });
assert.strictEqual(fresh.decision, 'WATCH');
const cycle = runCycle([base, { ...base, name:'TRAP / SOL', reserveUsd:20_000, fdvUsd:2_000_000 }]);
assert.strictEqual(cycle.scanned, 2); assert.strictEqual(cycle.alerts.length, 1);
assert.ok(memoFor(cycle).includes('SENTINEL MEMO'));
// R5 momentum with depth (old pool, deep reserve, big 1h move, sane FDV)
const momentum = evaluatePool({ ...base, reserveUsd:80_000, fdvUsd:800_000, volume24hUsd:100_000, change1h:35 });
assert.strictEqual(momentum.decision, 'WATCH'); assert.ok(momentum.reasons.some(r=>r.includes('R5')));
// ALERT outranks WATCH: a trap that is also new stays ALERT
const newTrap = evaluatePool({ ...base, reserveUsd:30_000, fdvUsd:3_000_000, volume24hUsd:50_000,
  createdAt:new Date(Date.now()-1*3.6e6).toISOString() });
assert.strictEqual(newTrap.decision, 'ALERT');
// Memo cites endpoints, attribution and the not-advice line; degraded cycles say so
const memo = memoFor(cycle, { degraded:'new_pools unavailable — trending only', sourceLabel:'GeckoTerminal public API (CoinGecko onchain dataset)' });
assert.ok(memo.includes('trending_pools') && memo.includes('new_pools'));
assert.ok(memo.includes('Data by CoinGecko API') && memo.includes('not financial advice'));
assert.ok(memo.includes('Degraded cycle') && memo.includes('served by'));
// normalizePool parses the CoinGecko onchain shape and tolerates gaps
const n = normalizePool({ attributes:{ address:'ABC', name:'X / SOL', reserve_in_usd:'12345.6',
  fdv_usd:'99999', volume_usd:{h24:'555'}, price_change_percentage:{h1:'-3.2'},
  transactions:{h1:{buys:7,sells:3}}, pool_created_at:'2026-12-13T00:00:00Z' } }, 'new');
assert.strictEqual(n.address,'ABC'); assert.ok(Math.abs(n.reserveUsd-12345.6)<0.01);
assert.strictEqual(n.buys1h,7); assert.strictEqual(n.source,'new');
assert.strictEqual(normalizePool({}, 'trending').reserveUsd, 0);
console.log('policy tests: ALL PASS');
