// Netlify Function: ws-stock
// ---------------------------------------------------------------------------
// Serves a compact handle -> stock-status map for the wholesale catalog so the
// portal can show live Shopify inventory WITHOUT anyone clicking "Samstilla".
//
// WHY THIS EXISTS
//   The old flow was: admin opens the portal, clicks "Samstilla", the browser
//   walks the public storefront feed and writes inStock overrides into the
//   Blob Store. Two failure modes made products sit on "Til á lager" forever:
//     1) Nobody clicks the button, so nothing ever syncs.
//     2) The public storefront feed (/products.json) only contains products
//        published to the Online Store — 49 catalog items are DRAFT in Shopify
//        and are therefore invisible to it, so they could never be corrected.
//   This endpoint solves both: it reads the Admin API (all statuses, real
//   inventory numbers) server-side and the client overlays it on every load.
//
// SOURCES, in order of preference
//   1) Shopify Admin API   — needs SHOPIFY_STORE_DOMAIN + SHOPIFY_ADMIN_TOKEN
//                            (same env vars oos-data.js already uses).
//                            Sees DRAFT/ARCHIVED products too.
//   2) Public storefront   — https://www.seidkarlinn.is/products.json
//                            No credentials, but published products only.
//   The response always says which source produced it, so a silent downgrade
//   is visible in the payload instead of showing up as wrong stock.
//
// AVAILABILITY RULE
//   tracked inventory  -> available = totalInventory > 0
//   untracked          -> available = true (nothing to count)
//   Wholesale deliberately ignores "continue selling when out of stock": a
//   buyer must not be able to order units that do not physically exist.
//
// RESPONSE
//   { ok, source, generatedAt, count,
//     stock: { "<handle>": { a: 1|0, q: n, k: "<sku / vörunúmer>" } } }
//   `k` is the SKU, which is the same number as "Vörunúmer" in the Söluvörur
//   spreadsheet (verified against it on 2026-09-09). The portal shows it on the
//   product detail panel; ws-vorunumer.js reads it from this map.
//
// CACHING
//   In-memory per warm container (TTL below) + CDN cache, so a page-load storm
//   costs one upstream fetch. Stock does not need to be second-accurate.

const regla = require('../lib/regla');

const SHOPIFY_API_VERSION = '2024-10';
const CACHE_TTL_MS = 5 * 60 * 1000;   // in-process
const CDN_MAX_AGE = 300;              // seconds, Netlify edge
const STORE_PUBLIC_BASE = 'https://www.seidkarlinn.is';

// Products whose variants are listed separately in the wholesale catalogue.
const VARIANT_HANDLES = ['seidkarlinn-hunangskambur-250g'];

let _cache = null;   // { at: epochMs, payload: {...} }

// ── Catalogue products the public storefront feed cannot see (2026-12-10) ──
// DRAFT/ARCHIVED products are not on /products.json, so while the Admin API
// env vars are unset they were simply missing from the stock map and the
// portal kept index.html's baked-in "Til á lager" — e.g. the bulk
// freeze-dried fruit (Bláber 15kg, Jarðarber 5kg, Bananar 12kg), which are
// 0 in Shopify. Snapshot from the Shopify Admin API on 2026-12-10:
//   k = SKU (lets the Regla overlay below keep these live), q = qty then.
// Only used for handles the live source did not return, so once
// SHOPIFY_ADMIN_TOKEN is set the Admin API figures win automatically.
const OFF_FEED_SNAPSHOT = {
  'seidkarlinn-hafjalla-hunang-med-kamb-500g': { k: '1554', q: 0, s: 'DRAFT' },
  'seidkarlinn-blaber-30g': { k: '1581', q: 120, s: 'DRAFT' },
  'seidkarlinn-solber-30g': { k: '1583', q: 192, s: 'DRAFT' },
  'jardarber-25g-seidkarlinn': { k: '1653', q: 267, s: 'DRAFT' },
  'blaber-lifraen-15kg-seidkarlinn': { k: 'BLABER-15KG', q: 0, s: 'DRAFT' },
  'jardarber-5kg-seidkarlinn': { k: 'JARDARBER-5KG', q: 0, s: 'DRAFT' },
  'bananar-lifraenir-12kg-seidkarlinn': { k: 'BANANAR-12KG', q: 0, s: 'DRAFT' },
  'naturavit-rosemary-water-100ml': { k: '1317', q: 0, s: 'ARCHIVED' },
  'bath-brush-bamboo': { k: '1599', q: 0, s: 'ARCHIVED' },
  'dental-floss-in-bamboo-case': { k: '1588', q: 46, s: 'DRAFT' },
  'krg-pure-extract': { k: '1419', q: 0, s: 'DRAFT' },
  'natural-multi-cleaner-pure-unscented-0-45l': { k: '1255', q: 5, s: 'DRAFT' },
  'natural-multi-cleaner-fresh-citrus-0-45l': { k: '1256', q: 2, s: 'DRAFT' },
  'natural-multi-cleaner-rose-garden-0-45l': { k: '1257', q: 2, s: 'DRAFT' },
  'natural-multi-cleaner-nordic-forest-0-45l': { k: '1258', q: 0, s: 'DRAFT' },
  'bucket-runny-orange-honey-10kg': { k: '1650', q: 1, s: 'DRAFT' },
  'bucket-runny-pyrenees-honey-10kg': { k: '1651', q: 1, s: 'DRAFT' },
};

/* ── Source 1: Admin API (all product statuses) ─────────────────────────── */
async function fromAdminApi(storeDomain, adminToken) {
  const endpoint = `https://${storeDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  // variants(first: 1) only — one variant per product across this catalogue —
  // which keeps the query cost at 250 x 2 = 500, still inside the 1000 limit.
  const query = `
    query Stock($cursor: String) {
      products(first: 250, after: $cursor) {
        edges {
          node {
            handle
            status
            totalInventory
            tracksInventory
            variants(first: 1) { edges { node { sku } } }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  `;

  const stock = {};
  let cursor = null;
  let hasNext = true;
  let requests = 0;

  while (hasNext && requests < 12) {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': adminToken,
      },
      body: JSON.stringify({ query, variables: { cursor } }),
    });
    if (!res.ok) throw new Error('Admin API HTTP ' + res.status);
    const json = await res.json();
    if (json.errors) throw new Error(JSON.stringify(json.errors));
    requests++;

    json.data.products.edges.forEach((e) => {
      const n = e.node;
      if (!n || !n.handle) return;
      const tracked = n.tracksInventory !== false;
      const qty = typeof n.totalInventory === 'number' ? n.totalInventory : null;
      // Untracked DRAFT/ARCHIVED products with nothing on hand (the bulk
      // freeze-dried fruit) are not sellable stock — show them sold out.
      const available = tracked
        ? (qty !== null && qty > 0)
        : !(n.status !== 'ACTIVE' && !(qty > 0));
      const sku = n.variants?.edges?.[0]?.node?.sku || null;
      stock[n.handle] = { a: available ? 1 : 0, q: qty, s: n.status, k: sku };
    });

    hasNext = json.data.products.pageInfo.hasNextPage;
    cursor = json.data.products.pageInfo.endCursor;
  }

  // Per-variant stock for wholesale listings that split one Shopify product
  // into several entries (url ?variant=<id>). Keyed "<handle>#<variantId>".
  // Separate small query so the main loop's cost stays at variants(first: 1).
  try {
    const vq = `query V($q: String!) { products(first: 10, query: $q) { edges { node { handle variants(first: 20) { edges { node { id sku inventoryQuantity } } } } } } }`;
    const q = VARIANT_HANDLES.map((h) => `handle:${h}`).join(' OR ');
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': adminToken },
      body: JSON.stringify({ query: vq, variables: { q } }),
    });
    const json = res.ok ? await res.json() : null;
    (json?.data?.products?.edges || []).forEach((e) => {
      const n = e.node;
      (n?.variants?.edges || []).forEach((ve) => {
        const v = ve.node;
        const vid = String(v.id).split('/').pop();
        const qty = typeof v.inventoryQuantity === 'number' ? v.inventoryQuantity : null;
        stock[`${n.handle}#${vid}`] = { a: qty !== null && qty > 0 ? 1 : 0, q: qty, s: stock[n.handle]?.s, k: v.sku || null };
      });
    });
  } catch (e) { /* per-variant stock is best-effort */ }

  return { source: 'admin', stock };
}

/* ── Source 2: public storefront feed (published products only) ─────────── */
async function fromPublicFeed() {
  const stock = {};
  for (let page = 1; page <= 10; page++) {
    // NOTE: the store 302-redirects /products.json to /is-is/products.json.
    // fetch() follows that automatically; do not "fix" the URL by hardcoding
    // the locale — the default locale can change in Shopify.
    const res = await fetch(`${STORE_PUBLIC_BASE}/products.json?limit=250&page=${page}`);
    if (!res.ok) break;
    const data = await res.json();
    const products = data.products || [];
    if (!products.length) break;
    products.forEach((p) => {
      const available = (p.variants || []).some((v) => v.available);
      const withSku = (p.variants || []).find((v) => v.sku);
      stock[p.handle] = {
        a: available ? 1 : 0,
        q: null,
        s: 'ACTIVE',
        k: withSku ? String(withSku.sku) : null,
      };
      (p.variants || []).forEach((v) => {
        stock[`${p.handle}#${v.id}`] = { a: v.available ? 1 : 0, q: null, s: 'ACTIVE', k: v.sku ? String(v.sku) : null };
      });
    });
    if (products.length < 250) break;
  }
  return { source: 'public', stock };
}

async function buildPayload() {
  const storeDomain = process.env.SHOPIFY_STORE_DOMAIN;
  const adminToken = process.env.SHOPIFY_ADMIN_TOKEN;
  let result = null;
  let adminError = null;

  if (storeDomain && adminToken) {
    try {
      result = await fromAdminApi(storeDomain, adminToken);
    } catch (err) {
      adminError = err.message;
    }
  } else {
    adminError = 'SHOPIFY_STORE_DOMAIN / SHOPIFY_ADMIN_TOKEN not set';
  }

  if (!result) result = await fromPublicFeed();

  for (const [h, snap] of Object.entries(OFF_FEED_SNAPSHOT)) {
    if (result.stock[h]) continue;
    result.stock[h] = { a: snap.q > 0 ? 1 : 0, q: snap.q, s: snap.s, k: snap.k, z: 1 };
  }

  // ── Regla overlay (2026-09-24) ─────────────────────────────────────────
  // When the Regla web service is configured, Regla is the stock authority
  // for every product whose Vörunúmer (k) exists there with stock control on.
  // Products missing from Regla keep the Shopify figure. Set REGLA_STOCK=off
  // to disable without removing the credentials.
  let reglaError, reglaApplied = 0;
  if (regla.configured() && String(process.env.REGLA_STOCK || 'on').toLowerCase() !== 'off') {
    try {
      const rs = await regla.stock();
      for (const handle of Object.keys(result.stock)) {
        const e = result.stock[handle];
        const hit = e && e.k ? rs[String(e.k).trim()] : null;
        if (!hit || !hit.ctl || hit.q === null) continue;
        e.q = hit.q;
        e.a = hit.q > 0 ? 1 : 0;
        e.r = 1;   // stock figure came from Regla
        reglaApplied++;
      }
    } catch (err) {
      reglaError = err.message;
    }
  }

  // The catalogue stores non-ASCII handles percent-encoded in product.url
  // (latero-flora%E2%84%A2-gh) while Shopify returns them decoded
  // (latero-flora™-gh). Publish both spellings so the client lookup hits.
  for (const key of Object.keys(result.stock)) {
    if (!/[^\x00-\x7f]/.test(key)) continue;
    const [h, v] = key.split('#');
    const enc = encodeURIComponent(h) + (v ? '#' + v : '');
    if (!result.stock[enc]) result.stock[enc] = result.stock[key];
  }

  return {
    ok: true,
    source: result.source + (reglaApplied ? '+regla' : ''),
    reglaApplied: reglaApplied || undefined,
    reglaError,
    // Present when we wanted the Admin API but had to fall back: the portal
    // then only covers published products, so this is worth surfacing.
    adminError: result.source === 'admin' ? undefined : adminError,
    generatedAt: new Date().toISOString(),
    count: Object.keys(result.stock).length,
    stock: result.stock,
  };
}

exports.handler = async (event) => {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Content-Type': 'application/json',
    // Browsers revalidate; the CDN absorbs the traffic.
    'Cache-Control': 'public, max-age=0, must-revalidate',
    'Netlify-CDN-Cache-Control': `public, max-age=${CDN_MAX_AGE}, stale-while-revalidate=600`,
  };

  if (event.httpMethod === 'OPTIONS') {
    return { statusCode: 204, headers, body: '' };
  }

  const fresh = event.queryStringParameters?.fresh === '1';

  try {
    if (!fresh && _cache && Date.now() - _cache.at < CACHE_TTL_MS) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ..._cache.payload, cached: true }),
      };
    }
    const payload = await buildPayload();
    _cache = { at: Date.now(), payload };
    return { statusCode: 200, headers, body: JSON.stringify(payload) };
  } catch (err) {
    // Serve a stale payload rather than nothing: a slightly old stock map is
    // far better for the portal than falling back to the baked-in catalogue.
    if (_cache) {
      return {
        statusCode: 200,
        headers,
        body: JSON.stringify({ ..._cache.payload, cached: true, stale: true, error: err.message }),
      };
    }
    return { statusCode: 502, headers, body: JSON.stringify({ ok: false, error: err.message }) };
  }
};
