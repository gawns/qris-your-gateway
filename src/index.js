// Entry Worker Payment Gateway QRIS DANA + Auto Approve + Telegram Admin Bot + Discord Webhook.
// Routing:
//   POST /webhook               -> Telegram Bot webhook (perintah user/admin & inline confirm)
//   GET  /api/products          -> Daftar produk untuk storefront
//   POST /api/shop/*            -> Quote, checkout QRIS dinamis, status polling, cancel, keys, history
//   POST /api/payment/notify    -> Webhook listener APK/EXE (HMAC-SHA256) -> auto-approve
//   POST /api/payment/heartbeat -> Heartbeat listener APK/EXE (HMAC-SHA256)
//   GET/POST /api/discord/*     -> Authorize Discord OAuth2 & DM delivery
//   GET/POST /api/telegram/*    -> Tautan akun Telegram
//   POST /api/discord           -> Discord Bot Interactions
//   GET  /bayar                 -> Halaman pembayaran QRIS (public/payment.html)
//   GET  /                      -> Example Storefront Aplikasi (public/index.html)
import { handleTelegramWebhook } from './webhook.js';
import { handleProducts } from './products.js';
import { htmlVars } from './config.js';
import {
  shopQuote, shopCreate, shopOrder, shopOrders, shopCancel, shopCopied, shopDelete,
  shopKeys, shopResend, shopHistory, shopSend, shopRecent, paymentNotify, paymentHeartbeat, shopCron,
} from './checkout.js';
import { discordInteraction } from './discord-bot.js';
import {
  discordLink, discordCallback, discordStatus, discordTest, discordUnlink,
  telegramLink, telegramUnlink, telegramCallback,
} from './discord-link.js';
import { handleMastumbasWebhook } from './lib/mastumbas-sync.js';

const API_ROUTES = {
  '/api/products': (request, env, ctx) => handleProducts(request, ctx),
  '/api/shop/quote': (request) => shopQuote(request),
  '/api/shop/checkout': (request, env, ctx) => shopCreate(request, ctx),
  '/api/shop/order': (request) => shopOrder(request),
  '/api/shop/orders': (request) => shopOrders(request),
  '/api/shop/cancel': (request, env, ctx) => shopCancel(request, ctx),
  '/api/shop/copied': (request) => shopCopied(request),
  '/api/shop/delete': (request) => shopDelete(request),
  '/api/shop/keys': (request) => shopKeys(request),
  '/api/shop/resend': (request) => shopResend(request),
  '/api/shop/history': (request) => shopHistory(request),
  '/api/shop/send': (request) => shopSend(request),
  '/api/shop/recent': (request, env, ctx) => shopRecent(request, ctx),
  '/api/discord/link': (request) => discordLink(request),
  '/api/discord/callback': (request) => discordCallback(request),
  '/api/discord/status': (request) => discordStatus(request),
  '/api/discord/test': (request) => discordTest(request),
  '/api/discord/unlink': (request) => discordUnlink(request),
  '/api/telegram/link': (request) => telegramLink(request),
  '/api/telegram/callback': (request) => telegramCallback(request),
  '/api/telegram/unlink': (request) => telegramUnlink(request),
  '/api/payment/notify': (request, env, ctx) => paymentNotify(request, ctx),
  '/api/payment/heartbeat': (request) => paymentHeartbeat(request),
  '/api/mastumbas/webhook': (request, env, ctx) => handleMastumbasWebhook(request, env, ctx),
  '/api/discord': (request, env, ctx) => discordInteraction(request, ctx),
};

async function serveHtml(asset, { allowTelegramFrame = false } = {}) {
  let text = await asset.text();
  for (const [token, value] of Object.entries(htmlVars())) text = text.split(token).join(value);
  const headers = new Headers(asset.headers);
  headers.delete('content-length');
  headers.delete('etag');
  headers.set('Cache-Control', asset.ok ? 'public, max-age=0, must-revalidate' : 'no-store');
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (allowTelegramFrame) headers.delete('X-Frame-Options');
  else headers.set('X-Frame-Options', 'DENY');
  headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
  const scriptSrc = allowTelegramFrame
    ? "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://telegram.org; "
    : "script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com; ";
  const frameAncestors = allowTelegramFrame
    ? "frame-ancestors https://web.telegram.org https://*.telegram.org;"
    : "frame-ancestors 'none';";
  headers.set('Content-Security-Policy',
    "default-src 'self'; " +
    scriptSrc +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src https://fonts.gstatic.com; " +
    "img-src 'self' data:; " +
    "connect-src 'self'; " +
    "base-uri 'self'; " +
    "form-action 'self'; " +
    "object-src 'none'; " +
    frameAncestors
  );
  return new Response(text, { status: asset.status, headers });
}

async function fetchAsset(request, env, path, opts = {}) {
  const headers = new Headers(request.headers);
  headers.delete('if-none-match');
  headers.delete('if-modified-since');
  const url = new URL(request.url);
  url.pathname = path;
  const asset = await env.ASSETS.fetch(new Request(url, { method: request.method, headers }));
  const isHtml = (asset.headers.get('content-type') || '').includes('text/html');
  return isHtml && (asset.ok || asset.status === 404) ? serveHtml(asset, opts) : asset;
}

async function notFound(request, env) {
  if ((request.headers.get('Accept') || '').includes('text/html')) {
    const page = await fetchAsset(request, env, '/404');
    if (page.status === 404 || page.ok) {
      const headers = new Headers(page.headers);
      headers.set('Cache-Control', 'no-store');
      return new Response(request.method === 'HEAD' ? null : page.body, { status: 404, headers });
    }
  }
  return new Response(JSON.stringify({ error: { message: 'Not found', code: 404 } }), {
    status: 404,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    },
  });
}

async function route(request, env, ctx) {
  const url = new URL(request.url);

  if (url.pathname === '/webhook' && request.method === 'POST') {
    return handleTelegramWebhook(request, env, ctx);
  }

  const handler = API_ROUTES[url.pathname.replace(/\/+$/, '')];
  if (handler) return handler(request, env, ctx);
  if (url.pathname.startsWith('/api/')) return notFound(request, env);

  if (url.pathname.replace(/\/+$/, '') === '/bayar') {
    return fetchAsset(request, env, '/payment', { allowTelegramFrame: true });
  }

  const path = url.pathname === '/index.html' ? '/' : url.pathname;
  const asset = await fetchAsset(request, env, path);
  if (asset.status !== 404) return asset;
  return notFound(request, env);
}

export default {
  async scheduled(event, env, ctx) {
    const now = (event && Number(event.scheduledTime)) || Date.now();
    const minute = Math.floor(now / 60000);
    if (minute % 5 === 0) {
      const isHourly = minute % 60 === 0;
      const isMtSync = minute % 30 === 0;
      ctx.waitUntil(
        shopCron(now, { runCleanup: isHourly, runMtSync: isMtSync })
          .catch((e) => console.error('shopCron:', e && e.message))
      );
    }
  },
  async fetch(request, env, ctx) {
    try {
      return await route(request, env, ctx);
    } catch (e) {
      console.error('unhandled error:', e && e.message);
      return new Response(JSON.stringify({ error: { message: 'Internal error', type: 'gateway_error', code: 500 } }), {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
        },
      });
    }
  },
};
