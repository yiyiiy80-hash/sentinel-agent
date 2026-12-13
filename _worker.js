// Sentinel Cloudflare Pages worker.
// /api/*  -> CoinGecko onchain data. If COINGECKO_API_KEY secret is set,
//            uses api.coingecko.com (Demo/Pro header). Otherwise falls back
//            to GeckoTerminal's public API (CoinGecko's onchain dataset,
//            same response shape) so the live demo works with zero secrets.
// /rpc    -> Solana public RPC proxy, read-only method allowlist only.
// The API key never reaches the browser or the repo.
const ALLOWED = [
  /^onchain\/networks\/solana\/(trending_pools|new_pools)$/,
  /^onchain\/networks\/solana\/pools\/[A-Za-z0-9]+(\/trades)?$/,
  /^onchain\/networks\/solana\/tokens\/multi\/[A-Za-z0-9,]+$/,
  /^onchain\/networks\/solana\/tokens\/[A-Za-z0-9]+$/,
];
const RPC_METHODS = new Set(['getBalance', 'getTokenAccountsByOwner', 'getAccountInfo']);

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/rpc') return rpcProxy(request);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405);
    const path = url.pathname.slice('/api/'.length);
    if (!ALLOWED.some((re) => re.test(path))) return json({ error: 'endpoint_not_allowed' }, 403);

    const cache = caches.default;
    const cacheKey = new Request(`https://sentinel-cache.internal/${path}${url.search}`);
    const hit = await cache.match(cacheKey);
    if (hit) return hit;

    let upstream, headers = { accept: 'application/json' };
    if (env.COINGECKO_API_KEY) {
      upstream = `https://api.coingecko.com/api/v3/${path}${url.search}`;
      headers[env.COINGECKO_PLAN === 'pro' ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key'] = env.COINGECKO_API_KEY;
    } else {
      upstream = `https://api.geckoterminal.com/api/v2/${path.replace(/^onchain\//, '')}${url.search}`;
    }
    let res;
    try {
      res = await fetch(upstream, { headers, signal: AbortSignal.timeout(10_000) });
    } catch {
      return json({ error: 'upstream_unavailable' }, 502);
    }
    const body = await res.text();
    const out = new Response(body, {
      status: res.status,
      headers: {
        'content-type': 'application/json',
        'cache-control': res.ok ? 'public, max-age=120' : 'no-store',
        'x-sentinel-source': env.COINGECKO_API_KEY ? 'coingecko-api' : 'geckoterminal-public',
      },
    });
    if (res.ok) ctx.waitUntil(cache.put(cacheKey, out.clone()));
    return out;
  },
};

async function rpcProxy(request) {
  if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  let payload;
  try { payload = await request.json(); } catch { return json({ error: 'bad_json' }, 400); }
  const calls = Array.isArray(payload) ? payload : [payload];
  if (calls.length > 4 || calls.some((c) => !RPC_METHODS.has(c.method))) {
    return json({ error: 'rpc_method_not_allowed' }, 403);
  }
  const res = await fetch('https://api.mainnet-beta.solana.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return new Response(await res.text(), {
    status: res.status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}
