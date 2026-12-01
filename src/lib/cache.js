// Cache di edge Cloudflare (pengganti "s-maxage" Vercel). Respons harus punya header
// Cache-Control: public, s-maxage=N. Catatan: Cache API hanya aktif di custom domain
// (domain sendiri), tidak di *.workers.dev; di workers.dev kode tetap jalan tanpa cache.
export async function edgeCached(request, ctx, build, ignoreQuery = true) {
  if (request.method !== 'GET') return build();
  const url = new URL(request.url);
  const key = new Request(url.origin + url.pathname + (ignoreQuery ? '' : url.search), { method: 'GET' });
  const cache = typeof caches !== 'undefined' ? caches.default : null;
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch { /* abaikan: lanjut tanpa cache */ }
  }
  const res = await build();
  if (cache) {
    try { ctx.waitUntil(cache.put(key, res.clone())); } catch { /* abaikan */ }
  }
  return res;
}
