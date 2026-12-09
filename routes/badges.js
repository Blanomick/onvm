// Badges des comptes :
//  - bleu  : automatique, forte audience (BADGE_BLUE_MIN abonnés, 1000 par défaut)
//  - jaune : personnalité politique ou religieuse, donné par l'administration ONVM
//  - noir  : donné par l'administration ONVM
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();
const BLUE_MIN = () => Math.max(1, Number(process.env.BADGE_BLUE_MIN) || 1000);
const ADMIN_BADGES = ['gold', 'black'];

let ready = null;
function ensure() {
  if (!ready) {
    ready = db.schema
      .hasColumn('users', 'badge')
      .then((has) => (has ? null : db.schema.alterTable('users', (t) => t.string('badge', 10).nullable())))
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}

const cache = new Map(); // id -> { value, at }
const TTL = 5 * 60 * 1000;

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !process.env.JWT_SECRET) return null;
  try {
    return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

async function isAdmin(userId) {
  if (!userId) return false;
  const list = String(process.env.ADMIN_USER_IDS || '28')
    .split(',')
    .map((x) => Number(x.trim()))
    .filter(Boolean);
  if (list.includes(Number(userId))) return true;
  try {
    const row = await db('users').where({ id: userId }).first('isAdmin');
    return Boolean(row?.isAdmin);
  } catch {
    return false;
  }
}

async function adminOnly(req, res, next) {
  const userId = me(req);
  if (!(await isAdmin(userId))) return res.status(403).json({ error: 'Réservé à l’administration ONVM.' });
  req.adminId = userId;
  next();
}

async function computeBadges(ids) {
  await ensure();
  const now = Date.now();
  const out = {};
  const missing = [];
  ids.forEach((id) => {
    const hit = cache.get(id);
    if (hit && now - hit.at < TTL) out[id] = hit.value;
    else missing.push(id);
  });
  if (missing.length) {
    const [users, counts] = await Promise.all([
      db('users').whereIn('id', missing).select('id', 'badge'),
      db('follows').whereIn('followingId', missing).groupBy('followingId').select('followingId').count({ n: '*' }),
    ]);
    const followers = new Map(counts.map((r) => [Number(r.followingId), Number(r.n)]));
    users.forEach((u) => {
      const value = ADMIN_BADGES.includes(u.badge) ? u.badge : (followers.get(Number(u.id)) || 0) >= BLUE_MIN() ? 'blue' : null;
      cache.set(Number(u.id), { value, at: now });
      out[u.id] = value;
    });
  }
  return out;
}

// GET /api/badges?ids=1,2,3 → { "1": "blue", "2": null, … }
router.get('/', async (req, res) => {
  const ids = [...new Set(String(req.query.ids || '').split(',').map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 200);
  if (!ids.length) return res.json({});
  try {
    res.set('Cache-Control', 'public, max-age=120');
    res.json(await computeBadges(ids));
  } catch (error) {
    console.error('[BADGES]', error.message);
    res.json({});
  }
});

// Suis-je administrateur ? (pour afficher la page de gestion)
router.get('/admin/me', async (req, res) => {
  res.json({ admin: await isAdmin(me(req)), blueMin: BLUE_MIN() });
});

// Recherche de comptes pour l'administration
router.get('/admin/users', adminOnly, async (req, res) => {
  try {
    await ensure();
    const q = String(req.query.q || '').trim();
    const query = db('users').select('id', 'username', 'profilePicture', 'badge').orderBy('id', 'desc').limit(30);
    if (q) query.whereRaw('LOWER(username) LIKE ?', [`%${q.toLowerCase()}%`]);
    const users = await query;
    const counts = users.length
      ? await db('follows').whereIn('followingId', users.map((u) => u.id)).groupBy('followingId').select('followingId').count({ n: '*' })
      : [];
    const followers = new Map(counts.map((r) => [Number(r.followingId), Number(r.n)]));
    res.json({
      blueMin: BLUE_MIN(),
      users: users.map((u) => ({ ...u, followers: followers.get(Number(u.id)) || 0 })),
    });
  } catch (error) {
    console.error('[BADGES] admin :', error.message);
    res.status(500).json({ error: 'Recherche impossible.' });
  }
});

// Donner ou retirer le badge jaune / noir
router.put('/admin/:userId', adminOnly, async (req, res) => {
  const userId = Number(req.params.userId);
  const badge = ADMIN_BADGES.includes(req.body?.badge) ? req.body.badge : null;
  if (!userId) return res.status(400).json({ error: 'Compte invalide.' });
  try {
    await ensure();
    await db('users').where({ id: userId }).update({ badge });
    cache.delete(userId);
    const value = (await computeBadges([userId]))[userId] || null;
    res.json({ ok: true, badge: value });
  } catch (error) {
    console.error('[BADGES] attribution :', error.message);
    res.status(500).json({ error: 'Action impossible.' });
  }
});

module.exports = router;
