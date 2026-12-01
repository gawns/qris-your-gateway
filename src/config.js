// ============================================================================================
// KONFIGURASI DOMAIN: semua nama domain/subdomain di proyek ini diatur dari sini.
//
// Cara ganti (pilih salah satu):
//   1. Ubah nilai DEFAULTS di bawah, lalu commit; atau
//   2. Ubah "vars" di wrangler.jsonc (nama variabelnya sama dengan kunci DEFAULTS); atau
//   3. Tambah variabel dengan nama yang sama di dashboard (Settings > Variables and Secrets).
// Urutan prioritas: env var > DEFAULTS.
//
// Hasil dengan nilai bawaan:
//   website      https://athhj.my.id
//   proxy        https://api.athhj.my.id/v1
// ============================================================================================
import { env } from 'cloudflare:workers';

const DEFAULTS = {
  BASE_DOMAIN: 'athhj.my.id',    // domain utama (zone di Cloudflare)
  SITE_SUBDOMAIN: '',            // kosong = website di domain utama; isi mis. "www" untuk www.<domain>
  PROXY_SUBDOMAIN: 'api',        // proxy berbayar -> api.<domain>
  SITE_URL: '',                  // kosong = otomatis dari domain di atas. Isi kalau toko/website
                                 // yang ditampilkan di pesan error ada di alamat lain.
  EXTRA_PROXY_HOSTS: '',         // host tambahan yang diperlakukan sebagai proxy berbayar,
                                 // pisahkan koma. Contoh masa transisi: "cloud.ghaiyyaz.my.id"
};

const clean = (v) => String(v).trim().toLowerCase().replace(/^\.+|\.+$/g, '');
const get = (key) => (env[key] !== undefined && env[key] !== null ? String(env[key]) : DEFAULTS[key]);
const list = (v) => String(v || '').split(/[\s,]+/).map(clean).filter(Boolean);

export const baseDomain = () => clean(get('BASE_DOMAIN'));
const hostOf = (sub) => (clean(sub) ? `${clean(sub)}.${baseDomain()}` : baseDomain());

export const siteHost = () => hostOf(get('SITE_SUBDOMAIN'));
export const proxyHost = () => hostOf(get('PROXY_SUBDOMAIN'));

export const siteUrl = () => String(get('SITE_URL') || `https://${siteHost()}`).trim().replace(/\/+$/, '');
export const proxyBaseUrl = () => `https://${proxyHost()}/v1`;

export const isProxyHost = (host) => {
  const h = clean(host);
  return h === proxyHost() || list(get('EXTRA_PROXY_HOSTS')).includes(h);
};

// Placeholder di public/index.html yang diganti saat halaman dikirim.
export const htmlVars = () => ({
  '{{SITE_URL}}': siteUrl(),
  '{{PROXY_URL}}': proxyBaseUrl(),
});

// ── Convert Key: billing & flush config ──────────────────────────────────────

// Grace period sebelum key balance_exhausted dihapus dari DB (§6a).
export const GRACE_MS = 15 * 60 * 1000; // 15 menit

// Bulk Convert pacing (§8 revised).
export const BULK_MAX_KEYS = 30;      // maks key per batch
export const BULK_COOLDOWN_MS = 60_000; // jeda antar batch (ms)

// Harga per 1 juta token (USD). Update dari halaman harga resmi masing-masing provider.
// Perilaku fallback jika model tidak ada di tabel: pakai harga tertinggi provider itu (§0).
export const PRICING = {
  anthropic: {
    'claude-fable-5':     { in: 10,  out: 50,  cache: 1.00  },
    'claude-fable-5-1':   { in: 10,  out: 50,  cache: 0.25  },
    'claude-fable-5-2':   { in: 8,   out: 40,  cache: 0.20  },
    'claude-haiku-5-5':   { in: 0.1, out: 0.5, cache: 0.01  },
    'claude-opus-4-6':    { in: 5,   out: 25,  cache: 0.50  },
    'claude-opus-4-7':    { in: 5,   out: 25,  cache: 0.50  },
    'claude-opus-4-8':    { in: 5,   out: 25,  cache: 0.50  },
    'claude-opus-5':      { in: 5,   out: 25,  cache: 0.50  },
    'claude-opus-5-5':    { in: 4,   out: 20,  cache: 0.20  },
    'claude-sonnet-4-6':  { in: 3,   out: 15,  cache: 0.30  },
    'claude-sonnet-5':    { in: 2,   out: 10,  cache: 0.20  },
    'claude-sonnet-5-5':  { in: 2,   out: 10,  cache: 0.10  },
  },
  openai: {
    'gpt-5.6-sol':   { in: 4,  out: 20, cache: 0.40 },
    'gpt-5.6-terra': { in: 2,  out: 12, cache: 0.20 },
    'gpt-6-sol':     { in: 2,  out: 10, cache: 0.20 },
    'gpt-6-astra':   { in: 10, out: 50, cache: 1.00 },
    'gpt-6.1-sol':   { in: 2,  out: 10, cache: 0.10 },
    'gpt-6.1-terra': { in: 1,  out: 5,  cache: 0.05 },
    'gpt-6.2-astra': { in: 8,  out: 40, cache: 0.40 },
    'gpt-6.2-sol':   { in: 2,  out: 10, cache: 0.10 },
  },
};
