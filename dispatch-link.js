/* US Tow Dispatch connection (2026-12-29).
   Dispatch reads the shop list and sends driver visits here. It signs in with its own key
   (never the team password); a signed-in team member can read the key once to paste into Dispatch. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

module.exports = function dispatchLink({ app, pool, requireAuth, insertShop }) {
  async function linkKey() {
    await pool.query('INSERT INTO dispatch_link(id,key) VALUES(1,$1) ON CONFLICT (id) DO NOTHING',
      [crypto.randomBytes(24).toString('hex')]);
    return (await pool.query('SELECT key FROM dispatch_link WHERE id=1')).rows[0].key;
  }
  async function requireKey(req, res, next) {
    try {
      const given = Buffer.from(String(req.get('authorization') || '').replace(/^Bearer /i, ''));
      if (!given.length) return res.status(401).json({ error: 'unauthorized' });
      const want = Buffer.from(await linkKey());
      if (given.length !== want.length || !crypto.timingSafeEqual(given, want))
        return res.status(401).json({ error: 'unauthorized' });
      next();
    } catch (e) { next(e); }
  }

  app.get('/api/dispatch-key', requireAuth, async (req, res, next) => {
    try { res.json({ key: await linkKey() }); } catch (e) { next(e); }
  });

  app.get('/api/dispatch/shops', requireKey, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'SELECT id,name,address,zip,phone,category,lat,lng FROM shops ORDER BY id');
      res.json(rows);
    } catch (e) { next(e); }
  });

  // Safe to send twice: external_ref is Dispatch's own id for the stop.
  app.post('/api/dispatch/visits', requireKey, async (req, res, next) => {
    try {
      const v = req.body || {};
      if (!v.externalRef || !v.when) return res.status(400).json({ error: 'externalRef and when required' });
      let shopId = +v.shopId || null;
      if (shopId && !(await pool.query('SELECT 1 FROM shops WHERE id=$1', [shopId])).rows.length) shopId = null;
      const prior = (await pool.query('SELECT shop_id FROM visits WHERE external_ref=$1', [v.externalRef])).rows[0];
      if (!shopId && prior) shopId = prior.shop_id;
      if (!shopId) {
        const s = v.newShop || {};
        if (!s.name) return res.status(400).json({ error: 'shopId or newShop.name required' });
        shopId = (await insertShop('columbus', { ...s, notes: 'Added from a tow job' })).id;
      }
      const c = v.contact || {};
      const m = v.materials || null;
      const notes = [
        `Tow job ${v.jobNumber || ''} — driver ${v.driverName || 'unknown'}`,
        m ? `Left: ${m.penPyramid ? 'pen pyramid' : 'no pen pyramid'}, ${m.postcards || 0} postcard(s)` : '',
        c.name ? `Card from ${[c.name, c.title, c.phone, c.email].filter(Boolean).join(', ')}` : '',
        v.note || '',
      ].filter(Boolean).join('\n');
      const { rows } = await pool.query(
        `INSERT INTO visits(shop_id,when_ts,materials,met,follow_up,notes,external_ref,card_image)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (external_ref) DO UPDATE SET materials=EXCLUDED.materials, met=EXCLUDED.met,
           follow_up=EXCLUDED.follow_up, notes=EXCLUDED.notes,
           card_image=COALESCE(EXCLUDED.card_image, visits.card_image)
         RETURNING id`,
        [shopId, String(v.when).slice(0, 16), !!(m && (m.penPyramid || m.postcards > 0)), !!c.name,
          v.followUp || null, notes, v.externalRef, v.cardImage || null]);
      if (c.name) {
        await pool.query(
          `UPDATE shops SET manager_name=$2, manager_phone=COALESCE(NULLIF($3,''),manager_phone),
             manager_email=COALESCE(NULLIF($4,''),manager_email), updated_at=now() WHERE id=$1`,
          [shopId, c.name, c.phone || '', c.email || '']);
      }
      res.json({ shopId, visitId: rows[0].id });
    } catch (e) { next(e); }
  });

  app.get('/api/visits/:id/card', requireAuth, async (req, res, next) => {
    try {
      const row = (await pool.query('SELECT card_image FROM visits WHERE id=$1', [+req.params.id])).rows[0];
      const m = row && /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(row.card_image || '');
      if (!m) return res.status(404).end();
      res.type(m[1]).send(Buffer.from(m[2], 'base64'));
    } catch (e) { next(e); }
  });

  return {
    async init() {
      await pool.query('CREATE TABLE IF NOT EXISTS dispatch_link(id INTEGER PRIMARY KEY, key TEXT NOT NULL)');
      await pool.query('ALTER TABLE visits ADD COLUMN IF NOT EXISTS external_ref TEXT, ADD COLUMN IF NOT EXISTS card_image TEXT');
      await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_visits_external_ref ON visits(external_ref)');
      // One-time add of auto shops and dealerships from OpenStreetMap (© OpenStreetMap contributors).
      await pool.query('CREATE TABLE IF NOT EXISTS data_loads(name TEXT PRIMARY KEY, at TIMESTAMPTZ DEFAULT now())');
      const file = path.join(__dirname, 'places-osm.json');
      const done = await pool.query("SELECT 1 FROM data_loads WHERE name='osm-2026-12'");
      if (done.rows.length || !fs.existsSync(file)) return;
      const have = (await pool.query("SELECT name,lat,lng FROM shops WHERE market_slug='columbus'")).rows;
      const key = (n) => String(n).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
      let added = 0;
      for (const p of JSON.parse(fs.readFileSync(file, 'utf8'))) {
        const dup = have.some((h) => key(h.name) === key(p.name)
          && Math.hypot((h.lat - p.lat) * 111320, (h.lng - p.lng) * 85300) < 400);
        if (dup) continue;
        await insertShop('columbus', p);
        added++;
      }
      await pool.query("INSERT INTO data_loads(name) VALUES('osm-2026-12')");
      console.log('Added ' + added + ' shops and dealerships from OpenStreetMap');
    },
  };
};
