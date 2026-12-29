'use strict';
const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const cookieParser = require('cookie-parser');
const { Pool } = require('pg');

const PORT = process.env.PORT || 3000;
const APP_PASSWORD = process.env.APP_PASSWORD || 'changeme';
// A random per-boot secret prevents forging the auth cookie from the known default HMAC.
// (Trade-off: logins reset on restart until SESSION_SECRET is set in Railway.)
let SESSION_SECRET = process.env.SESSION_SECRET;
if (!SESSION_SECRET || SESSION_SECRET === 'dev-secret-change-me') {
  SESSION_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('[security] SESSION_SECRET not set — generated a random one; logins reset on restart. Set SESSION_SECRET in Railway to persist sessions.');
}
if (APP_PASSWORD === 'changeme') console.warn('[security] APP_PASSWORD is the default — set a strong APP_PASSWORD in Railway.');
const DATABASE_URL = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5433/fieldcrm';
const REPORT_PRICE_CENTS = parseInt(process.env.REPORT_PRICE_CENTS || '4900', 10);
function baseUrl(req) { return (process.env.BASE_URL || (req.protocol + '://' + req.get('host'))).replace(/\/$/, ''); }

// Railway internal hostnames don't use SSL; external proxies and most hosted PG do
const needsSSL = /rlwy\.net|railway\.app|amazonaws|neon\.tech|supabase/.test(DATABASE_URL)
  && !DATABASE_URL.includes('.railway.internal');
const pool = new Pool({ connectionString: DATABASE_URL, ssl: needsSSL ? { rejectUnauthorized: false } : false });

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '30mb' }));
app.use(cookieParser());

/* ---------- auth (single shared password -> signed cookie) ---------- */
function tok() { return crypto.createHmac('sha256', SESSION_SECRET).update('fieldcrm-v1').digest('hex'); }
function authed(req) { return req.cookies && req.cookies.fcrm === tok(); }
function requireAuth(req, res, next) { if (authed(req)) return next(); res.status(401).json({ error: 'unauthorized' }); }

// The ONLY routes that answer without a login. Everything else must use requireAuth (or, for the app page, redirect
// to /login.html). test/auth.test.js fails if any route outside this list responds to an anonymous request.
//   login / logout / session check / SSO: needed to sign in
//   /d/:token, /r/:token, /report.html, /api/shared/:token(/claim), /buy/:token: customer share links, gated by an
//     unguessable token (documents: 128-bit; reports: 72-bit, and the full report only after a verified payment)
//   /seo-engine.js, /config/industries/:name: the public SEO engine (redirects to the SEO tool)
//   /healthz: uptime probe
const PUBLIC_ROUTES = ['POST /api/login', 'POST /api/logout', 'GET /api/me', 'GET /api/sso', 'GET /sso/login', 'GET /sso/callback',
  'GET /d/:token', 'GET /api/shared/:token', 'POST /api/shared/:token/claim', 'GET /buy/:token', 'GET /r/:token', 'GET /report.html',
  'GET /seo-engine.js', 'GET /config/industries/:name', 'GET /login.html', 'GET /healthz'];
// Shared team password: slow down guessing (10 tries per 15 minutes per IP).
app.post('/api/login', rateLimit({ windowMs: 15 * 60000, max: 10 }), (req, res) => {
  const pw = (req.body && req.body.password) || '';
  if (pw !== APP_PASSWORD) return res.status(401).json({ error: 'Wrong password' });
  res.cookie('fcrm', tok(), { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 180 * 24 * 3600 * 1000 });
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { res.clearCookie('fcrm'); res.json({ ok: true }); });
app.get('/api/me', (req, res) => res.json({ authed: authed(req) }));

/* ---------- Roadside SSO (OpenID Connect, code + PKCE) ----------
   /sso/login sends the browser to Roadside; /sso/callback verifies the round-trip and grants the
   same signed cookie the team password does. Configure ROADSIDE_SSO_ISSUER / CLIENT_ID / CLIENT_SECRET
   (and optionally ROADSIDE_SSO_REDIRECT_URI) on the service. */
const SSO = {
  issuer: (process.env.ROADSIDE_SSO_ISSUER || '').replace(/\/+$/, ''),
  clientId: process.env.ROADSIDE_SSO_CLIENT_ID || 'crmcolumbus',
  clientSecret: process.env.ROADSIDE_SSO_CLIENT_SECRET || '',
  redirectUri: process.env.ROADSIDE_SSO_REDIRECT_URI || '',
};
const ssoEnabled = () => !!(SSO.issuer && SSO.clientSecret);
const b64url = (b) => Buffer.from(b).toString('base64url');
function ssoRedirectUri(req) { return SSO.redirectUri || `${req.protocol}://${req.get('host')}/sso/callback`; }
function ssoSign(payload) { return crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url'); }

app.get('/api/sso', (req, res) => res.json({ enabled: ssoEnabled() }));

app.get('/sso/login', (req, res) => {
  if (!ssoEnabled()) return res.redirect('/login.html?sso_error=' + encodeURIComponent('Single sign-on is not configured.'));
  const verifier = b64url(crypto.randomBytes(48));
  const state = b64url(crypto.randomBytes(24));
  const nonce = b64url(crypto.randomBytes(16));
  const saved = b64url(JSON.stringify({ s: state, n: nonce, v: verifier, exp: Date.now() + 600000 }));
  res.cookie('fcrm_sso', `${saved}.${ssoSign(saved)}`, { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 600000 });
  const q = new URLSearchParams({
    client_id: SSO.clientId, redirect_uri: ssoRedirectUri(req), response_type: 'code', scope: 'openid profile email roadside',
    state, nonce, code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
  });
  res.redirect(`${SSO.issuer}/oauth/authorize?${q}`);
});

app.get('/sso/callback', async (req, res) => {
  const fail = (m) => { res.clearCookie('fcrm_sso'); res.redirect('/login.html?sso_error=' + encodeURIComponent(m)); };
  try {
    const raw = (req.cookies && req.cookies.fcrm_sso) || '';
    const [payload, sig] = raw.split('.');
    if (!payload || sig !== ssoSign(payload)) return fail('Your sign-in session expired. Please try again.');
    const saved = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (saved.exp < Date.now() || req.query.state !== saved.s) return fail('Your sign-in session expired. Please try again.');
    if (req.query.error) return fail(req.query.error_description || 'Sign-in was refused by Roadside SSO.');
    const basic = Buffer.from(`${encodeURIComponent(SSO.clientId)}:${encodeURIComponent(SSO.clientSecret)}`).toString('base64');
    const tr = await fetch(`${SSO.issuer}/oauth/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', authorization: `Basic ${basic}` },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: String(req.query.code || ''), redirect_uri: ssoRedirectUri(req), code_verifier: saved.v }),
    });
    if (!tr.ok) return fail('Roadside SSO rejected the sign-in code.');
    const tokens = await tr.json();
    const idClaims = JSON.parse(Buffer.from(String(tokens.id_token || '').split('.')[1] || '', 'base64url').toString() || '{}');
    if (idClaims.nonce !== saved.n) return fail('Sign-in could not be verified.');
    const ur = await fetch(`${SSO.issuer}/oauth/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` } });
    if (!ur.ok) return fail('Could not read the Roadside profile.');
    const info = await ur.json();
    if (!info.email) return fail('Roadside account has no email.');
    console.log(`[sso] ${info.email} signed in via Roadside (${(info.roles || []).join(',')})`);
    res.clearCookie('fcrm_sso');
    res.cookie('fcrm', tok(), { httpOnly: true, sameSite: 'lax', secure: req.secure, maxAge: 180 * 24 * 3600 * 1000 });
    res.redirect('/');
  } catch (e) {
    console.error('[sso]', e);
    fail('Could not complete sign-in with Roadside SSO.');
  }
});

/* ---------- schema ---------- */
async function init() {
  await pool.query(`CREATE TABLE IF NOT EXISTS markets(
    slug TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    center_lat DOUBLE PRECISION NOT NULL,
    center_lng DOUBLE PRECISION NOT NULL,
    zoom INTEGER NOT NULL DEFAULT 11,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS shops(
    id SERIAL PRIMARY KEY,
    market_slug TEXT NOT NULL REFERENCES markets(slug),
    name TEXT NOT NULL,
    address TEXT NOT NULL DEFAULT '',
    zip TEXT NOT NULL DEFAULT '',
    phone TEXT NOT NULL DEFAULT '',
    email TEXT NOT NULL DEFAULT '',
    web TEXT NOT NULL DEFAULT '',
    contact TEXT NOT NULL DEFAULT '',
    category TEXT NOT NULL DEFAULT 'repair',
    lat DOUBLE PRECISION,
    lng DOUBLE PRECISION,
    notes TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`ALTER TABLE shops
    ADD COLUMN IF NOT EXISTS owner_name TEXT, ADD COLUMN IF NOT EXISTS owner_phone TEXT, ADD COLUMN IF NOT EXISTS owner_email TEXT,
    ADD COLUMN IF NOT EXISTS manager_name TEXT, ADD COLUMN IF NOT EXISTS manager_phone TEXT, ADD COLUMN IF NOT EXISTS manager_email TEXT,
    ADD COLUMN IF NOT EXISTS alliance_status TEXT,
    ADD COLUMN IF NOT EXISTS latest_grade TEXT, ADD COLUMN IF NOT EXISTS latest_score INTEGER,
    ADD COLUMN IF NOT EXISTS last_audit_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS last_report JSONB,
    ADD COLUMN IF NOT EXISTS voice_ai TEXT, ADD COLUMN IF NOT EXISTS voice_ai_provider TEXT, ADD COLUMN IF NOT EXISTS voice_ai_monthly TEXT,
    ADD COLUMN IF NOT EXISTS voice_ai_permin TEXT, ADD COLUMN IF NOT EXISTS voice_ai_setup TEXT,
    ADD COLUMN IF NOT EXISTS cc_processing TEXT, ADD COLUMN IF NOT EXISTS cc_company TEXT, ADD COLUMN IF NOT EXISTS cc_rate TEXT,
    ADD COLUMN IF NOT EXISTS industry TEXT,
    ADD COLUMN IF NOT EXISTS on_call_list BOOLEAN DEFAULT false, ADD COLUMN IF NOT EXISTS call_list_added_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS call_actions TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS call_list_note TEXT DEFAULT '',
    ADD COLUMN IF NOT EXISTS alliance_provider_id TEXT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_shops_call_list ON shops (on_call_list) WHERE on_call_list = true`);
  await pool.query(`CREATE TABLE IF NOT EXISTS audits(
    id SERIAL PRIMARY KEY,
    shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    report JSONB NOT NULL, score INTEGER, grade TEXT,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_audits_shop ON audits (shop_id, created_at DESC)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS shared_reports(
    token TEXT PRIMARY KEY, name TEXT, report JSONB NOT NULL, summary JSONB,
    paid BOOLEAN DEFAULT false, stripe_session TEXT, created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS visits(
    id SERIAL PRIMARY KEY,
    shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    when_ts TEXT NOT NULL,
    materials BOOLEAN NOT NULL DEFAULT false,
    met BOOLEAN NOT NULL DEFAULT false,
    sale BOOLEAN NOT NULL DEFAULT false,
    follow_up TEXT,
    notes TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS positions(
    device TEXT PRIMARY KEY,
    label TEXT NOT NULL DEFAULT 'Rep',
    lat DOUBLE PRECISION NOT NULL,
    lng DOUBLE PRECISION NOT NULL,
    accuracy DOUBLE PRECISION,
    updated_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS documents(
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    size INTEGER NOT NULL DEFAULT 0,
    share_token TEXT UNIQUE NOT NULL,
    data BYTEA NOT NULL,
    created_at TIMESTAMPTZ DEFAULT now()
  )`);
  await pool.query(`INSERT INTO markets(slug,name,center_lat,center_lng,zoom)
    VALUES('columbus','Columbus, OH',39.9829,-82.9855,11) ON CONFLICT (slug) DO NOTHING`);

  const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM shops');
  if (rows[0].n === 0) {
    const seedPath = path.join(__dirname, 'seed.json');
    if (fs.existsSync(seedPath)) {
      const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
      for (const s of seed) await insertShop('columbus', s);
      console.log('Seeded ' + seed.length + ' Columbus shops');
    }
  }
  await dispatch.init();
}

/* Fire-and-forget office notification. Point NOTIFY_WEBHOOK_URL at a
   GoHighLevel inbound webhook (or Zapier/Make) to sync field data. */
function notify(event, payload) {
  const url = process.env.NOTIFY_WEBHOOK_URL;
  if (!url) return;
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, at: new Date().toISOString(), ...payload }),
  }).catch(e => console.error('notify failed:', e.message));
}

/* ---------- Alliance sync (push signed-member shops to ustowalliance.com's registry/map) ----------
   Receiver contract (ustowalliance.com Django app, /api/webhooks/crmcolumbus/):
   HMAC-SHA256 hex of the raw JSON body, header X-CRMColumbus-Signature, shared secret
   CRMCOLUMBUS_WEBHOOK_SECRET (must match the value set in that app's env). Only
   alliance_status "member"/"verified_member" publish there; anything else is a no-op, so we
   don't bother calling for shops that aren't at member tier here either. */
const ALLIANCE_SYNC_URL = process.env.ALLIANCE_SYNC_URL || 'https://www.ustowalliance.com/api/webhooks/crmcolumbus/';
const CRMCOLUMBUS_WEBHOOK_SECRET = process.env.CRMCOLUMBUS_WEBHOOK_SECRET || '';
// CRMColumbus category/status values -> the values ustowalliance.com's webhook expects.
// 'other' and '' (no alliance profile) have no counterpart there, so they're just skipped.
const ALLIANCE_CATEGORY = { repair: 'repair', towing: 'towing', body: 'body_shop' };
const ALLIANCE_STATUS = { basic: 'member', elite: 'verified_member' };

async function syncToAlliance(shop) {
  if (!CRMCOLUMBUS_WEBHOOK_SECRET) return;
  const category = ALLIANCE_CATEGORY[shop.category];
  const allianceStatus = ALLIANCE_STATUS[shop.alliance_status];
  if (!category || !allianceStatus) return;

  let city = '', state = '';
  try {
    const { rows } = await pool.query('SELECT name FROM markets WHERE slug=$1', [shop.market_slug]);
    const marketName = rows[0] && rows[0].name.trim();
    if (marketName) {
      // Market names are usually "City, ST" but aren't guaranteed to be (e.g. edited
      // in the UI without a state) — fall back to the whole name as city rather than
      // silently sending nothing.
      if (marketName.includes(',')) {
        const [c, s] = marketName.split(',');
        city = c.trim(); state = s.trim();
      } else {
        city = marketName;
      }
    }
  } catch (e) { /* best-effort — city/state are optional on their side */ }

  const payload = {
    external_id: `crmcolumbus:${shop.id}`,
    category, alliance_status: allianceStatus,
    name: shop.name, phone: shop.phone, address: shop.address,
    city, state, zip: shop.zip, email: shop.email, website: shop.web,
    lat: shop.lat, lng: shop.lng, owner_name: shop.owner_name,
    updated_at: new Date().toISOString(),
  };
  const body = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', CRMCOLUMBUS_WEBHOOK_SECRET).update(body).digest('hex');
  try {
    const r = await fetch(ALLIANCE_SYNC_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CRMColumbus-Signature': signature },
      body,
    });
    const out = await r.json().catch(() => null);
    if (!r.ok) { console.error('alliance sync rejected:', r.status, out); return; }
    if (out && out.company_id != null && String(out.company_id) !== shop.alliance_provider_id) {
      await pool.query('UPDATE shops SET alliance_provider_id=$2 WHERE id=$1', [shop.id, String(out.company_id)]);
    }
  } catch (e) { console.error('alliance sync failed:', e.message); }
}

const SHOP_COLS = ['name', 'address', 'zip', 'phone', 'email', 'web', 'contact', 'category', 'lat', 'lng', 'notes',
  'owner_name', 'owner_phone', 'owner_email', 'manager_name', 'manager_phone', 'manager_email', 'alliance_status',
  'voice_ai', 'voice_ai_provider', 'voice_ai_monthly', 'voice_ai_permin', 'voice_ai_setup', 'cc_processing', 'cc_company', 'cc_rate', 'industry'];
function shopVals(b) {
  return [b.name || '', b.address || '', b.zip || '', b.phone || '', b.email || '', b.web || '',
    b.contact || '', b.category || 'repair',
    isFinite(+b.lat) ? +b.lat : null, isFinite(+b.lng) ? +b.lng : null, b.notes || '',
    b.owner_name || '', b.owner_phone || '', b.owner_email || '',
    b.manager_name || '', b.manager_phone || '', b.manager_email || '', b.alliance_status || '',
    b.voice_ai || '', b.voice_ai_provider || '', b.voice_ai_monthly || '', b.voice_ai_permin || '', b.voice_ai_setup || '',
    b.cc_processing || '', b.cc_company || '', b.cc_rate || '', b.industry || ''];
}
async function insertShop(market, b) {
  const q = `INSERT INTO shops(market_slug,${SHOP_COLS.join(',')})
    VALUES($1,${SHOP_COLS.map((_, i) => '$' + (i + 2)).join(',')}) RETURNING *`;
  return (await pool.query(q, [market, ...shopVals(b)])).rows[0];
}
function visitOut(v) {
  return { has_card: !!v.card_image, id: v.id, shop_id: v.shop_id, when: v.when_ts, materials: v.materials, met: v.met, sale: v.sale, follow_up: v.follow_up, notes: v.notes };
}

const dispatch = require('./dispatch-link')({ app, pool, requireAuth, insertShop });

/* ---------- markets ---------- */
app.get('/api/markets', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(`SELECT m.*, COUNT(s.id)::int AS shop_count
      FROM markets m LEFT JOIN shops s ON s.market_slug=m.slug
      GROUP BY m.slug ORDER BY m.name`);
    res.json(rows);
  } catch (e) { next(e); }
});
app.post('/api/markets', requireAuth, async (req, res, next) => {
  try {
    const { slug, name, center_lat, center_lng, zoom } = req.body;
    if (!slug || !name || !isFinite(+center_lat) || !isFinite(+center_lng))
      return res.status(400).json({ error: 'slug, name, center_lat, center_lng required' });
    const { rows } = await pool.query(
      `INSERT INTO markets(slug,name,center_lat,center_lng,zoom) VALUES($1,$2,$3,$4,$5)
       ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name, center_lat=EXCLUDED.center_lat, center_lng=EXCLUDED.center_lng, zoom=EXCLUDED.zoom
       RETURNING *`,
      [slug.toLowerCase().replace(/[^a-z0-9-]/g, '-'), name, +center_lat, +center_lng, +zoom || 11]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});

/* ---------- shops ---------- */
app.get('/api/shops', requireAuth, async (req, res, next) => {
  try {
    const market = req.query.market || 'columbus';
    const shops = (await pool.query('SELECT * FROM shops WHERE market_slug=$1 ORDER BY name', [market])).rows;
    const visits = (await pool.query(
      `SELECT v.* FROM visits v JOIN shops s ON s.id=v.shop_id WHERE s.market_slug=$1 ORDER BY v.when_ts`, [market])).rows;
    const byShop = {};
    visits.forEach(v => { (byShop[v.shop_id] = byShop[v.shop_id] || []).push(visitOut(v)); });
    res.json(shops.map(s => ({ ...s, visits: byShop[s.id] || [] })));
  } catch (e) { next(e); }
});
app.post('/api/shops', requireAuth, async (req, res, next) => {
  try {
    const b = req.body;
    if (!b.name) return res.status(400).json({ error: 'name required' });
    const shop = await insertShop(b.market || 'columbus', b);
    notify('shop.created', { shop });
    syncToAlliance(shop);
    res.json({ ...shop, visits: [] });
  } catch (e) { next(e); }
});
app.put('/api/shops/:id', requireAuth, async (req, res, next) => {
  try {
    const sets = SHOP_COLS.map((c, i) => c + '=$' + (i + 2)).join(',');
    const { rows } = await pool.query(
      `UPDATE shops SET ${sets}, updated_at=now() WHERE id=$1 RETURNING *`,
      [+req.params.id, ...shopVals(req.body)]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    notify('shop.updated', { shop: rows[0] });
    syncToAlliance(rows[0]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});
app.delete('/api/shops/:id', requireAuth, async (req, res, next) => {
  try {
    await pool.query('DELETE FROM shops WHERE id=$1', [+req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- call list (outreach queue built from audits + reviews) ---------- */
// Add/remove a business, with the actions needed (call / email / mail package) + a note.
app.post('/api/shops/:id/call-list', requireAuth, async (req, res, next) => {
  try {
    const on = !!(req.body && req.body.on);
    const actions = Array.isArray(req.body && req.body.actions)
      ? req.body.actions.filter(a => ['call', 'email', 'mail'].includes(a)).join(',') : '';
    const note = String((req.body && req.body.note) || '').slice(0, 500);
    const { rows } = await pool.query(
      `UPDATE shops SET on_call_list=$2,
         call_list_added_at = CASE WHEN $2 AND call_list_added_at IS NULL THEN now()
                                   WHEN $2 THEN call_list_added_at ELSE NULL END,
         call_actions=$3, call_list_note=$4, updated_at=now()
       WHERE id=$1 RETURNING *`,
      [+req.params.id, on, actions, note]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (e) { next(e); }
});
// The morning list: flagged businesses, worst grade first (scored before un-audited).
app.get('/api/call-list', requireAuth, async (req, res, next) => {
  try {
    const market = req.query.market;
    const params = []; let where = 's.on_call_list = true';
    if (market) { params.push(market); where += ' AND s.market_slug = $1'; }
    const { rows } = await pool.query(
      `SELECT s.* FROM shops s WHERE ${where}
       ORDER BY (s.latest_score IS NULL) ASC, s.latest_score ASC, s.call_list_added_at ASC`, params);
    res.json(rows);
  } catch (e) { next(e); }
});

/* ---------- visits ---------- */
app.post('/api/shops/:id/visits', requireAuth, async (req, res, next) => {
  try {
    const v = req.body;
    const { rows } = await pool.query(
      `INSERT INTO visits(shop_id,when_ts,materials,met,sale,follow_up,notes)
       VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [+req.params.id, v.when || new Date().toISOString().slice(0, 16),
       !!v.materials, !!v.met, !!v.sale, v.follow_up || null, v.notes || '']);
    const shop = (await pool.query('SELECT * FROM shops WHERE id=$1', [+req.params.id])).rows[0];
    notify('visit.logged', { shop, visit: visitOut(rows[0]) });
    res.json(visitOut(rows[0]));
  } catch (e) { next(e); }
});
app.delete('/api/visits/:id', requireAuth, async (req, res, next) => {
  try {
    await pool.query('DELETE FROM visits WHERE id=$1', [+req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});

/* ---------- bulk import ---------- */
app.post('/api/import', requireAuth, async (req, res, next) => {
  try {
    const { market, records, replace } = req.body;
    if (!market || !Array.isArray(records)) return res.status(400).json({ error: 'market and records[] required' });
    const mk = await pool.query('SELECT slug FROM markets WHERE slug=$1', [market]);
    if (!mk.rows.length) return res.status(400).json({ error: 'unknown market: ' + market });
    if (replace) await pool.query('DELETE FROM shops WHERE market_slug=$1', [market]);
    const existing = new Set(
      (await pool.query('SELECT name,address FROM shops WHERE market_slug=$1', [market]))
        .rows.map(r => (r.name + '|' + r.address).toLowerCase()));
    let added = 0;
    for (const b of records) {
      if (!b.name) continue;
      const k = (b.name + '|' + (b.address || '')).toLowerCase();
      if (existing.has(k)) continue;
      existing.add(k);
      await insertShop(market, b);
      added++;
    }
    res.json({ added, skipped: records.length - added });
  } catch (e) { next(e); }
});

/* ---------- documents (contracts, sales sheets) ---------- */
app.get('/api/docs', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'SELECT id,title,filename,mime,size,share_token,created_at FROM documents ORDER BY created_at DESC');
    res.json(rows);
  } catch (e) { next(e); }
});
app.post('/api/docs', requireAuth, async (req, res, next) => {
  try {
    const { title, filename, mime, data_b64 } = req.body;
    if (!filename || !data_b64) return res.status(400).json({ error: 'filename and data_b64 required' });
    const buf = Buffer.from(data_b64, 'base64');
    if (buf.length > 20 * 1024 * 1024) return res.status(400).json({ error: 'file too large (20 MB max)' });
    const token = crypto.randomBytes(16).toString('hex');
    const { rows } = await pool.query(
      `INSERT INTO documents(title,filename,mime,size,share_token,data) VALUES($1,$2,$3,$4,$5,$6)
       RETURNING id,title,filename,mime,size,share_token,created_at`,
      [title || filename, filename, mime || 'application/octet-stream', buf.length, token, buf]);
    res.json(rows[0]);
  } catch (e) { next(e); }
});
app.delete('/api/docs/:id', requireAuth, async (req, res, next) => {
  try {
    await pool.query('DELETE FROM documents WHERE id=$1', [+req.params.id]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
// Public share link — unguessable token, no login needed so customers can open it
app.get('/d/:token', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT filename,mime,data FROM documents WHERE share_token=$1', [req.params.token]);
    if (!rows.length) return res.status(404).send('Document not found');
    const d = rows[0];
    res.setHeader('Content-Type', d.mime);
    // Shared files are customer-facing: keep them out of search, never sniff types, and sandbox any uploaded HTML
    // (no scripts, opaque origin) so a document can never act as the CRM.
    res.set({ 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': 'sandbox allow-popups allow-modals' });
    res.setHeader('Content-Disposition', 'inline; filename="' + d.filename.replace(/"/g, '') + '"');
    res.send(d.data);
  } catch (e) { next(e); }
});

/* ---------- live rep position ---------- */
app.post('/api/position', requireAuth, async (req, res, next) => {
  try {
    const { device, label, lat, lng, accuracy } = req.body;
    if (!device || !isFinite(+lat) || !isFinite(+lng)) return res.status(400).json({ error: 'device, lat, lng required' });
    await pool.query(
      `INSERT INTO positions(device,label,lat,lng,accuracy,updated_at) VALUES($1,$2,$3,$4,$5,now())
       ON CONFLICT (device) DO UPDATE SET label=EXCLUDED.label, lat=EXCLUDED.lat, lng=EXCLUDED.lng, accuracy=EXCLUDED.accuracy, updated_at=now()`,
      [device, label || 'Rep', +lat, +lng, isFinite(+accuracy) ? +accuracy : null]);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get('/api/position', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT device,label,lat,lng,accuracy,updated_at FROM positions WHERE updated_at > now() - interval '15 minutes'`);
    res.json(rows);
  } catch (e) { next(e); }
});

/* ---------- SEO audit (Blue Collar AI engine) — SSRF-hardened fetch ---------- */
const dns = require('dns').promises;
const net = require('net');
function ipIsPrivate(ipRaw) {
  let s = String(ipRaw || '').toLowerCase();
  const m = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/); if (m) s = m[1]; // IPv4-mapped IPv6
  if (net.isIPv4(s)) {
    const p = s.split('.').map(Number);
    if (p.some(n => isNaN(n) || n < 0 || n > 255)) return true;
    if (p[0] === 0 || p[0] === 127 || p[0] === 10) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 169 && p[1] === 254) return true;              // link-local + cloud metadata
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT 100.64/10
    if (p[0] === 192 && p[1] === 0 && p[2] === 0) return true;
    if (p[0] >= 224) return true;                                // multicast / reserved
    return false;
  }
  if (net.isIPv6(s)) {
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fe80') || s.startsWith('fc') || s.startsWith('fd')) return true;
    return false;
  }
  return true;
}
function isBlockedHostname(hRaw) {
  const h = String(hRaw || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^\d+$/.test(h)) return true;                          // decimal integer IP
  if (/^0x[0-9a-f.]+$/i.test(h)) return true;                // hex
  if (/^0[0-7]/.test(h) && /^[0-7.]+$/.test(h)) return true; // octal dotted
  return false;
}
function isPrivateHost(hRaw) {
  if (isBlockedHostname(hRaw)) return true;
  const h = String(hRaw || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(h)) return ipIsPrivate(h);
  return false;
}
async function assertPublicHost(hostname) {
  if (isBlockedHostname(hostname)) throw Object.assign(new Error('blocked host'), { code: 403 });
  if (net.isIP(hostname)) { if (ipIsPrivate(hostname)) throw Object.assign(new Error('blocked host'), { code: 403 }); return; }
  let addrs; try { addrs = await dns.lookup(hostname, { all: true }); } catch (e) { throw Object.assign(new Error('dns failed'), { code: 502 }); }
  if (!addrs.length || addrs.some(a => ipIsPrivate(a.address))) throw Object.assign(new Error('blocked host'), { code: 403 });
}
async function guardedFetch(target, fetchOpts) {
  let u; try { u = new URL(target); } catch (e) { throw Object.assign(new Error('bad url'), { code: 400 }); }
  if (!/^https?:$/.test(u.protocol)) throw Object.assign(new Error('only http/https'), { code: 400 });
  await assertPublicHost(u.hostname);
  const r = await fetch(u.href, Object.assign({ redirect: 'follow' }, fetchOpts || {}));
  try { const fu = new URL(r.url || u.href); if (fu.hostname !== u.hostname) await assertPublicHost(fu.hostname); }
  catch (e) { throw Object.assign(new Error('blocked host (redirect)'), { code: 403 }); }
  return r;
}
function rateLimit({ windowMs, max }) {
  const hits = new Map();
  return function (req, res, next) {
    const now = Date.now(); const k = req.ip || 'anon';
    let e = hits.get(k);
    if (!e || now > e.reset) { e = { count: 0, reset: now + windowMs }; hits.set(k, e); }
    e.count++;
    if (hits.size > 5000) { for (const [kk, vv] of hits) { if (now > vv.reset) hits.delete(kk); } }
    if (e.count > max) { res.set('Retry-After', String(Math.ceil((e.reset - now) / 1000))); return res.status(429).json({ error: 'rate limited' }); }
    next();
  };
}
const PAGE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9',
  'Upgrade-Insecure-Requests': '1', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none',
};
// Limits sized for a 500-page crawl; the SEO engine waits out a 429 and asks again, so a limit never cuts a crawl short.
app.get('/api/proxy', requireAuth, rateLimit({ windowMs: 60000, max: 300 }), async (req, res) => {
  const target = req.query.url;
  if (!target) return res.status(400).send('missing url');
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await guardedFetch(target, { signal: ctrl.signal, headers: PAGE_HEADERS });
    const body = await r.text();
    res.set('Access-Control-Allow-Origin', '*');
    res.set('X-Final-Url', r.url || target);  // lets the SEO engine tell a clean 200 from a followed redirect
    res.status(r.status).type('text/plain; charset=utf-8').send(body);
  } catch (e) { const code = e && e.code ? e.code : 502; res.status(code).send(code === 403 ? 'blocked host' : code === 400 ? 'bad url' : 'fetch failed'); } finally { clearTimeout(t); }
});
// URL status checks for the SEO engine (canonical targets, internal links). Same contract as the public tool's
// /api/linkcheck: redirects are NOT followed, and a robots noindex (meta or X-Robots-Tag) is reported.
// Same as the public SEO tool's linkCheck (keep the two identical).
async function linkCheck(target) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await guardedFetch(target, { signal: ctrl.signal, headers: PAGE_HEADERS, redirect: 'manual' });
    const status = r.status;
    let location = r.headers.get('location') || null;
    if (location) { try { location = new URL(location, target).href; } catch (e) { /* keep raw */ } }
    let noindex = /noindex/i.test(r.headers.get('x-robots-tag') || '');
    let challenged = false, canonical = null;
    const contentType = r.headers.get('content-type') || '';
    const headers = pickHeaders(r.headers);
    let bytes = Number(r.headers.get('content-length')) || null;
    const html = /html|xml/i.test(contentType) || !contentType;
    if ((status === 200 && html) || status === 403 || status === 503) {
      const body = await r.text();
      bytes = bytes || Buffer.byteLength(body);
      const head = body.slice(0, 400000);
      if (status === 200 && /<meta[^>]+name=["']?(robots|googlebot)["']?[^>]*content=["'][^"']*noindex/i.test(head)) noindex = true;
      if (status === 200) { const m = head.match(/<link[^>]+rel=["']?canonical["']?[^>]*>/i); const h = m && m[0].match(/href=["']([^"']+)["']/i); if (h) { try { canonical = new URL(h[1], target).href; } catch (e) { canonical = h[1]; } } }
      challenged = status !== 200 && /just a moment|cf-chl|challenge-platform|cf-mitigated|enable javascript and cookies/i.test(head);
    } else if (status === 200 && !bytes) {
      // Assets without a Content-Length (images, scripts): count the bytes, up to 20 MB.
      const reader = r.body && r.body.getReader ? r.body.getReader() : null; let n = 0;
      if (reader) { while (true) { const { done, value } = await reader.read(); if (done) break; n += value.length; if (n > 20e6) { try { await reader.cancel(); } catch (e) { /* ignore */ } break; } } }
      bytes = n || null;
    } else { try { await r.body?.cancel(); } catch (e) { /* ignore */ } }
    return { url: target, status, location, noindex, challenged, contentType, bytes, canonical, headers };
  } catch (e) {
    return { url: target, status: 0, location: null, noindex: false, challenged: false, error: 'fetch failed' };
  } finally { clearTimeout(t); }
}
// Response headers worth keeping per URL (hosting / CDN / caching / indexing signals).
const KEEP_HEADERS = ['server', 'x-powered-by', 'cf-ray', 'cf-cache-status', 'x-vercel-id', 'x-nf-request-id', 'x-amz-cf-id', 'x-served-by', 'x-cache',
  'via', 'x-kinsta-cache', 'x-wpe-backend', 'wpe-backend', 'x-litespeed-cache', 'x-sucuri-id', 'x-github-request-id', 'x-wix-request-id', 'x-shopify-stage',
  'x-squarespace-served-by', 'cache-control', 'last-modified', 'x-robots-tag', 'strict-transport-security', 'content-type', 'content-length', 'content-encoding', 'link'];
function pickHeaders(h) { const o = {}; KEEP_HEADERS.forEach(k => { const v = h.get(k); if (v) o[k] = String(v).slice(0, 300); }); return o; }
app.post('/api/linkcheck', requireAuth, rateLimit({ windowMs: 60000, max: 120 }), async (req, res) => {
  const list = [...new Set((Array.isArray(req.body && req.body.urls) ? req.body.urls : []).map(String).filter(u => /^https?:\/\//i.test(u)))].slice(0, 60);
  const results = []; let i = 0;
  await Promise.all(Array.from({ length: 6 }, async () => { while (i < list.length) { const u = list[i++]; results.push(await linkCheck(u)); } }));
  res.json({ results });
});
// Headless rendering (JS sites) via a rendering API — key stays server-side. Off until RENDER_API_KEY is set.
app.get('/api/render', requireAuth, rateLimit({ windowMs: 60000, max: 30 }), async (req, res) => {
  const key = process.env.RENDER_API_KEY;
  if (!key) return res.status(503).send('render_not_configured');
  const target = req.query.url;
  if (!target) return res.status(400).send('missing url');
  let u; try { u = new URL(target); } catch (e) { return res.status(400).send('bad url'); }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).send('only http/https');
  if (isPrivateHost(u.hostname)) return res.status(403).send('blocked host');
  const provider = (process.env.RENDER_PROVIDER || 'scrapingbee').toLowerCase();
  const api = provider === 'scraperapi'
    ? 'https://api.scraperapi.com/?api_key=' + encodeURIComponent(key) + '&render=true&url=' + encodeURIComponent(u.href)
    : 'https://app.scrapingbee.com/api/v1/?api_key=' + encodeURIComponent(key) + '&render_js=true&url=' + encodeURIComponent(u.href);
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 45000);
  try {
    const r = await fetch(api, { signal: ctrl.signal });
    const body = await r.text();
    res.set('Access-Control-Allow-Origin', '*');
    res.status(r.ok ? 200 : 502).type('text/plain; charset=utf-8').send(body);
  } catch (e) { res.status(502).send('render failed'); } finally { clearTimeout(t); }
});
app.get('/api/seo-config', requireAuth, (req, res) => res.json({ psiKey: process.env.PAGESPEED_KEY || '', emailEnabled: !!process.env.RESEND_API_KEY, stripeEnabled: !!process.env.STRIPE_SECRET_KEY, reportPriceCents: REPORT_PRICE_CENTS, renderEnabled: !!process.env.RENDER_API_KEY }));
async function sendEmail({ to, subject, html, text }) {
  const key = process.env.RESEND_API_KEY;
  if (!key) return { ok: false, error: 'email_not_configured' };
  // Ensure the sender shows a friendly display name ("Blue Collar AI"), not a bare address,
  // regardless of how MAIL_FROM is set. Resend expects the format: Name <address>.
  let from = (process.env.MAIL_FROM || 'reports@towgrade.com').trim();
  const lt = from.indexOf('<');
  const hasName = lt > 0 && from.slice(0, lt).trim().length > 0;
  if (!hasName) { const addr = from.replace(/[<>]/g, '').trim(); from = 'Blue Collar AI <' + addr + '>'; }
  try {
    const body = { from, to: Array.isArray(to) ? to : [to], subject, html }; if (text) body.text = text;
    const r = await fetch('https://api.resend.com/emails', { method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) { const t = await r.text().catch(() => ''); return { ok: false, status: r.status, body: t }; }
    return { ok: true };
  } catch (e) { return { ok: false, error: e.message }; }
}
app.post('/api/send-report', requireAuth, rateLimit({ windowMs: 600000, max: 60 }), async (req, res) => {
  const { to, subject, html, text } = req.body || {};
  if (!to || !/.+@.+\..+/.test(to) || !html) return res.status(400).json({ error: 'to_and_html_required' });
  if (!process.env.RESEND_API_KEY) return res.status(503).json({ error: 'email_not_configured' });
  const r = await sendEmail({ to, subject: subject || 'Your SEO Audit', html, text });
  if (r && r.ok) return res.json({ ok: true });
  return res.status(502).json({ error: 'send_failed', detail: (r && (r.body || r.error)) || null });
});
// Geocode a place (for radius search centers)
app.get('/api/geocode', requireAuth, rateLimit({ windowMs: 60000, max: 60 }), async (req, res) => {
  const key = process.env.GOOGLE_MAPS_API_KEY || process.env.PLACES_API_KEY;
  if (!key) return res.status(503).json({ error: 'geocode_not_configured' });
  const q = (req.query.q || '').trim();
  if (!q) return res.status(400).json({ error: 'q required' });
  try {
    const j = await fetch('https://maps.googleapis.com/maps/api/geocode/json?address=' + encodeURIComponent(q) + '&key=' + key).then(r => r.json());
    const loc = j.results && j.results[0] && j.results[0].geometry && j.results[0].geometry.location;
    if (!loc) return res.json({ found: false });
    res.json({ found: true, lat: loc.lat, lng: loc.lng });
  } catch (e) { res.status(502).json({ error: 'geocode_failed' }); }
});
// Google Places lookup — find a business's website/phone from name + location (field speed)
// Google Business Profile lookup — identical to the SEO tool's places.js (name + phone, address fallback, phone
// match wins). Keep the two copies the same.
const placesDigits = s => String(s || '').replace(/\D/g, '').replace(/^1(?=\d{10}$)/, '');
const placesNorm = s => String(s || '').toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, ' ').trim();

// Choose among place details: phone match first, then a name match, else the first candidate.
function pickPlace(cands, want) {
  const phone = placesDigits(want && want.phone), name = placesNorm(want && want.name);
  if (!cands.length) return null;
  if (phone) { const byPhone = cands.find(c => placesDigits(c.formatted_phone_number || c.international_phone_number) === phone); if (byPhone) return { place: byPhone, matchedBy: 'phone' }; }
  if (name) { const byName = cands.find(c => { const n = placesNorm(c.name); return n && (n === name || n.includes(name) || name.includes(n)); }); if (byName) return { place: byName, matchedBy: 'name' }; }
  return { place: cands[0], matchedBy: 'first result' };
}

function makePlacesLookup(getJson, key) {
  const FIELDS = 'place_id,name,rating,user_ratings_total,url,formatted_address,formatted_phone_number,international_phone_number,reviews,website,opening_hours';
  const api = (p, q) => getJson('https://maps.googleapis.com/maps/api/place/' + p + '/json?' + q + '&key=' + encodeURIComponent(key));
  return async function placesLookup(name, opts) {
    opts = opts || {};
    const ids = [], add = list => (list || []).forEach(r => { if (r && r.place_id && !ids.includes(r.place_id)) ids.push(r.place_id); });
    const d = placesDigits(opts.phone);
    const tried = [];
    if (d.length === 10) { tried.push('phone'); add((await api('findplacefromtext', 'inputtype=phonenumber&fields=place_id&input=' + encodeURIComponent('+1' + d))).candidates); }
    if (name) { tried.push('name'); add(((await api('textsearch', 'query=' + encodeURIComponent(name + (opts.address ? ' ' + opts.address : '')))).results || []).slice(0, 5)); }
    if (!ids.length && opts.address) { tried.push('address'); add(((await api('textsearch', 'query=' + encodeURIComponent(opts.address))).results || []).slice(0, 3)); }
    if (!ids.length) return { found: false, query: { name: name || null, phone: opts.phone || null, address: opts.address || null }, tried };
    const details = (await Promise.all(ids.slice(0, 3).map(id => api('details', 'place_id=' + id + '&fields=' + FIELDS).then(j => j.result).catch(() => null)))).filter(Boolean);
    const pick = pickPlace(details, { phone: opts.phone, name });
    if (!pick) return { found: false, tried };
    const p = pick.place, oh = p.opening_hours;
    return {
      found: true, matchedBy: pick.matchedBy, candidates: details.length, tried,
      name: p.name, rating: p.rating, reviews: p.user_ratings_total, address: p.formatted_address, phone: p.formatted_phone_number, mapsUrl: p.url, website: p.website || null,
      // GBP hours; open247 = Google's "open 24 hours" (one period opening Sunday 00:00 with no close).
      hours: oh ? { weekdayText: oh.weekday_text || [], open247: !!(oh.periods && oh.periods.length === 1 && oh.periods[0].open && oh.periods[0].open.time === '0000' && !oh.periods[0].close) } : null,
      recent: (p.reviews || []).slice(0, 3).map(x => ({ author: x.author_name, rating: x.rating, text: x.text, when: x.relative_time_description })),
    };
  };
}
app.get('/api/places', requireAuth, rateLimit({ windowMs: 60000, max: 60 }), async (req, res) => {
  const key = process.env.PLACES_API_KEY || process.env.GOOGLE_MAPS_API_KEY;
  if (!key) return res.status(503).json({ error: 'places_not_configured' });
  const q = (req.query.q || '').trim(), phone = (req.query.phone || '').trim(), address = (req.query.address || '').trim();
  if (!q && !phone && !address) return res.status(400).json({ error: 'q required' });
  try { res.json(await makePlacesLookup(u => fetch(u).then(r => r.json()), key)(q, { phone, address })); }
  catch (e) { res.status(502).json({ error: 'places_failed' }); }
});
app.post('/api/shops/:id/audit', requireAuth, async (req, res, next) => {
  try {
    const { report, score, grade } = req.body || {};
    if (!report) return res.status(400).json({ error: 'report required' });
    const { rows } = await pool.query(
      'UPDATE shops SET last_report=$1, latest_score=$2, latest_grade=$3, last_audit_at=now(), updated_at=now() WHERE id=$4 RETURNING *',
      [JSON.stringify(report), (score == null ? null : score), grade || null, +req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    await pool.query('INSERT INTO audits(shop_id,report,score,grade) VALUES($1,$2,$3,$4)',
      [+req.params.id, JSON.stringify(report), (score == null ? null : score), grade || null]);
    notify('seo.audited', { shop: rows[0] });
    res.json(rows[0]);
  } catch (e) { next(e); }
});
app.get('/api/shops/:id/audits', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT id,score,grade,created_at FROM audits WHERE shop_id=$1 ORDER BY created_at DESC LIMIT 50', [+req.params.id]);
    res.json(rows);
  } catch (e) { next(e); }
});
app.get('/api/audits/:id', requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT report FROM audits WHERE id=$1', [+req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (e) { next(e); }
});

/* ---------- $49 hosted report (Stripe DIY) ---------- */
async function stripeCheckout(base, token, name) {
  const key = process.env.STRIPE_SECRET_KEY; if (!key) return null;
  const p = new URLSearchParams();
  p.set('mode', 'payment'); p.set('success_url', base + '/r/' + token + '?session_id={CHECKOUT_SESSION_ID}'); p.set('cancel_url', base + '/r/' + token);
  // The Stripe account is shared with seoreview and the Review Tracker: tag every session with this app.
  p.set('client_reference_id', token); p.set('metadata[app]', 'crmcolumbus'); p.set('metadata[report_token]', token);
  p.set('payment_intent_data[metadata][app]', 'crmcolumbus'); p.set('line_items[0][quantity]', '1');
  p.set('line_items[0][price_data][currency]', 'usd'); p.set('line_items[0][price_data][unit_amount]', String(REPORT_PRICE_CENTS));
  p.set('line_items[0][price_data][product_data][name]', 'Full SEO & AI Search Report' + (name ? (' — ' + name) : ''));
  try {
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions', { method: 'POST', headers: { 'Authorization': 'Bearer ' + key, 'Content-Type': 'application/x-www-form-urlencoded' }, body: p.toString() });
    if (!r.ok) { console.error('stripe', r.status, await r.text().catch(() => '')); return null; }
    return (await r.json()).url;
  } catch (e) { return null; }
}
// A paid Checkout session unlocks only the report it was bought for (checkout sets client_reference_id = token);
// without this check one purchase's session_id could unlock every shared report.
async function stripePaid(sid, token) {
  const key = process.env.STRIPE_SECRET_KEY; if (!key || !sid || !token) return false;
  try { const r = await fetch('https://api.stripe.com/v1/checkout/sessions/' + encodeURIComponent(sid), { headers: { 'Authorization': 'Bearer ' + key } }); if (!r.ok) return false;
    const s = await r.json(); const app = (s.metadata || {}).app;
    return s.payment_status === 'paid' && s.client_reference_id === token && (!app || app === 'crmcolumbus'); } catch (e) { return false; }
}
app.post('/api/shared', requireAuth, async (req, res, next) => {
  try {
    const { report, name, summary } = req.body || {}; if (!report) return res.status(400).json({ error: 'report required' });
    const token = crypto.randomBytes(9).toString('hex');
    await pool.query('INSERT INTO shared_reports(token,name,report,summary) VALUES($1,$2,$3,$4)', [token, name || null, JSON.stringify(report), summary ? JSON.stringify(summary) : null]);
    const base = baseUrl(req);
    res.json({ token, url: base + '/r/' + token, buy: base + '/buy/' + token });
  } catch (e) { next(e); }
});
app.get('/api/shared/:token', async (req, res, next) => {
  try {
    res.set('X-Robots-Tag', 'noindex');
    const { rows } = await pool.query('SELECT name,report,summary,paid FROM shared_reports WHERE token=$1', [req.params.token]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    const row = rows[0];
    res.json({ name: row.name, paid: row.paid, summary: row.summary, report: row.paid ? row.report : null, stripeEnabled: !!process.env.STRIPE_SECRET_KEY });
  } catch (e) { next(e); }
});
app.post('/api/shared/:token/claim', async (req, res, next) => {
  try {
    const paid = await stripePaid((req.body || {}).session_id, req.params.token);
    if (!paid) return res.json({ paid: false });
    await pool.query('UPDATE shared_reports SET paid=true, stripe_session=$1 WHERE token=$2', [(req.body || {}).session_id || null, req.params.token]);
    const { rows } = await pool.query('SELECT name,report,summary FROM shared_reports WHERE token=$1', [req.params.token]);
    if (!rows.length) return res.status(404).json({ error: 'not_found' });
    res.json({ paid: true, name: rows[0].name, report: rows[0].report, summary: rows[0].summary });
  } catch (e) { next(e); }
});
app.get('/buy/:token', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT name FROM shared_reports WHERE token=$1', [req.params.token]);
    if (!rows.length) return res.status(404).send('Report not found');
    if (!process.env.STRIPE_SECRET_KEY) return res.redirect('/r/' + req.params.token + '?nostripe=1');
    const url = await stripeCheckout(baseUrl(req), req.params.token, rows[0].name);
    return url ? res.redirect(url) : res.redirect('/r/' + req.params.token + '?payerr=1');
  } catch (e) { next(e); }
});
app.get(['/r/:token', '/report.html'], (req, res) => sendWithEngine(res, 'report.html'));

/* ---------- static ---------- */
// The SEO audit engine has ONE copy: seo-engine.js in the public SEO tool (chrispeer69/seoreview), served by its
// deploy. The CRM loads that same file, so an engine change is made once and both tools pick it up.
const SEO_ENGINE_URL = process.env.SEO_ENGINE_URL || 'https://seoreview-production.up.railway.app/seo-engine.js';
// Cache-busting: pages load the engine as /seo-engine.js?v=<engine version>, so a deploy of the engine is a new URL
// and no browser keeps running a cached copy. The version comes from the SEO tool (cached here for a minute).
let engineVer = { v: '', at: 0 };
async function currentEngineVersion() {
  if (Date.now() - engineVer.at < 60000) return engineVer.v;
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 3000);
    const r = await fetch(SEO_ENGINE_URL.replace(/seo-engine\.js$/, 'seo-engine.version'), { signal: ctrl.signal }).finally(() => clearTimeout(t));
    if (r.ok) engineVer = { v: String((await r.json()).version || ''), at: Date.now() };
  } catch (e) { engineVer.at = Date.now() - 50000; } // retry in ~10s; meanwhile fall back to a per-boot stamp
  return engineVer.v;
}
const BOOT_STAMP = Date.now().toString(36);
async function sendWithEngine(res, file) {
  const v = (await currentEngineVersion()) || BOOT_STAMP;
  const html = fs.readFileSync(path.join(__dirname, 'public', file), 'utf8').replace('<script src="/seo-engine.js"></script>', '<script src="/seo-engine.js?v=' + encodeURIComponent(v) + '"></script>');
  res.set('Cache-Control', 'no-cache').type('html').send(html);
}
app.get('/seo-engine.js', (req, res) => {
  const v = req.query.v ? '?v=' + encodeURIComponent(String(req.query.v)) : '';
  res.set('Cache-Control', 'no-cache'); res.redirect(302, SEO_ENGINE_URL + v);
});
// ...and its industry configs (fetched by the engine at /config/industries/<name>.json).
app.get('/config/industries/:name', (req, res) => { res.set('Cache-Control', 'no-cache'); res.redirect(302, SEO_ENGINE_URL.replace(/seo-engine\.js$/, '') + 'config/industries/' + encodeURIComponent(req.params.name)); });
app.get(['/', '/index.html'], (req, res) => {
  if (!authed(req)) return res.redirect('/login.html');
  sendWithEngine(res, 'index.html');
});
// No blanket static folder: public/ only holds three pages. index.html (the app) is login-only above, report.html
// is the share page (/r/:token), and login.html is the one page anyone may load. Anything else is a 404 — so no
// encoded-path trick (/%69ndex.html) can reach a file express.static would have decoded and served.
app.get('/login.html', (req, res) => { res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(__dirname, 'public', 'login.html')); });
app.get('/healthz', (req, res) => res.json({ ok: true }));
app.use((req, res) => res.status(404).type('text').send('Not found'));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'server error' });
});

if (require.main === module) {
  init().then(() => {
    app.listen(PORT, () => console.log('Field CRM running on port ' + PORT));
  }).catch(e => { console.error('DB init failed:', e); process.exit(1); });
}
// For tests (test/auth.test.js walks every route without a login).
module.exports = { app, PUBLIC_ROUTES };
