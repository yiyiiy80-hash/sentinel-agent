import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.argv[2] || 8791);
const MIME = { '.html':'text/html','.css':'text/css','.js':'text/javascript','.png':'image/png','.md':'text/markdown' };
createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);
  if (url.pathname.startsWith('/api/')) {
    const path = url.pathname.slice(5).replace(/^onchain\//, '');
    try {
      const up = await fetch(`https://api.geckoterminal.com/api/v2/${path}${url.search}`,
        { headers:{accept:'application/json'}, signal: AbortSignal.timeout(12_000) });
      res.writeHead(up.status, {'content-type':'application/json','x-sentinel-source':'geckoterminal-public'});
      return res.end(await up.text());
    } catch { res.writeHead(502, {'content-type':'application/json'}); return res.end('{"error":"upstream_unavailable"}'); }
  }
  if (url.pathname === '/rpc' && req.method === 'POST') {
    let body=''; for await (const ch of req) body+=ch;
    const up = await fetch('https://api.mainnet-beta.solana.com',{method:'POST',headers:{'content-type':'application/json'},body});
    res.writeHead(up.status,{'content-type':'application/json'}); return res.end(await up.text());
  }
  const file = url.pathname === '/' ? '/index.html' : url.pathname;
  const safe = normalize(join(root, file));
  if (!safe.startsWith(root)) { res.writeHead(403); return res.end(); }
  try { const b = await readFile(safe); res.writeHead(200,{'content-type':MIME[extname(safe)]||'application/octet-stream'}); res.end(b); }
  catch { res.writeHead(404); res.end('not found'); }
}).listen(port, () => console.log(`dev http://localhost:${port}`));
