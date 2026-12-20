// Numéros de téléphone : inscription / connexion par numéro, et retrouver ses proches
// (comme WhatsApp) à partir des contacts du téléphone ou d'un numéro tapé.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();
const DEFAULT_CC = process.env.DEFAULT_COUNTRY_CODE || '225'; // Côte d'Ivoire

// « 07 07 12 34 56 », « +225 0707123456 », « 00225… » → « +2250707123456 »
function normPhone(raw) {
  if (raw == null) return null;
  let s = String(raw).trim();
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (!d) return null;
  if (!plus && d.startsWith('00')) d = d.slice(2);
  else if (!plus && d.length === 10 && d.startsWith('0') && DEFAULT_CC === '225') d = DEFAULT_CC + d;
  else if (!plus && d.length <= 10 && !d.startsWith(DEFAULT_CC)) d = DEFAULT_CC + d.replace(/^0+/, '');
  if (d.length < 8 || d.length > 15) return null;
  return `+${d}`;
}

function looksLikePhone(q) {
  const s = String(q || '').trim();
  return /^[+\d][\d\s.\-()]{6,}$/.test(s) && s.replace(/\D/g, '').length >= 8;
}

let ready = null;
function ensurePhone() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasColumn('users', 'phone'))) {
        await db.schema.alterTable('users', (t) => t.string('phone', 20));
      }
      if (!(await db.schema.hasColumn('users', 'phone_discoverable'))) {
        await db.schema.alterTable('users', (t) => t.boolean('phone_discoverable').notNullable().defaultTo(true));
      }
      await db.raw('CREATE UNIQUE INDEX IF NOT EXISTS users_phone_unique ON users (phone) WHERE phone IS NOT NULL');
      // On peut maintenant s'inscrire sans e-mail (avec son numéro)
      await db.raw('ALTER TABLE users ALTER COLUMN email DROP NOT NULL').catch(() => undefined);
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

function tokenUser(req) {
  const raw = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
  try {
    return Number(jwt.verify(raw, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

// Anti-aspiration : limite les recherches de numéros par personne
const hits = new Map();
function tooMany(userId, cost, max = 6000) {
  const now = Date.now();
  const list = (hits.get(userId) || []).filter((h) => now - h.t < 3600000);
  const used = list.reduce((n, h) => n + h.c, 0);
  if (used + cost > max) return true;
  list.push({ t: now, c: cost });
  hits.set(userId, list);
  return false;
}

// Mon numéro
router.get('/me', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensurePhone();
    const u = await db('users').where({ id: me }).first('phone', 'phone_discoverable');
    res.json({ phone: u?.phone || null, discoverable: u?.phone_discoverable !== false });
  } catch (e) {
    console.error('[TÉLÉPHONE] me :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/me', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensurePhone();
    const patch = {};
    if ('phone' in (req.body || {})) {
      if (!req.body.phone) patch.phone = null;
      else {
        const phone = normPhone(req.body.phone);
        if (!phone) return res.status(400).json({ error: 'Numéro invalide. Exemple : 07 07 12 34 56' });
        const taken = await db('users').where({ phone }).whereNot({ id: me }).first('id');
        if (taken) return res.status(409).json({ error: 'Ce numéro est déjà utilisé par un autre compte.' });
        patch.phone = phone;
      }
    }
    if (typeof req.body?.discoverable === 'boolean') patch.phone_discoverable = req.body.discoverable;
    if (Object.keys(patch).length) await db('users').where({ id: me }).update(patch);
    const u = await db('users').where({ id: me }).first('phone', 'phone_discoverable');
    res.json({ phone: u?.phone || null, discoverable: u?.phone_discoverable !== false });
  } catch (e) {
    console.error('[TÉLÉPHONE] maj :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Mes contacts sur ONVM : on reçoit les numéros du répertoire (rien n'est enregistré)
router.post('/match', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensurePhone();
    const input = Array.isArray(req.body?.contacts) ? req.body.contacts.slice(0, 3000) : [];
    const byPhone = new Map();
    input.forEach((c) => {
      const phone = normPhone(typeof c === 'string' ? c : c?.phone);
      if (phone && !byPhone.has(phone)) byPhone.set(phone, typeof c === 'object' ? String(c?.name || '').slice(0, 80) : '');
    });
    if (!byPhone.size) return res.json({ users: [] });
    if (tooMany(me, byPhone.size)) return res.status(429).json({ error: 'Trop de recherches, réessaie dans une heure.' });
    const rows = await db('users')
      .whereIn('phone', [...byPhone.keys()])
      .andWhere('phone_discoverable', true)
      .whereNot({ id: me })
      .select('id', 'username', 'profilePicture', 'phone');
    res.json({
      users: rows.map((u) => ({ id: u.id, username: u.username, profilePicture: u.profilePicture, contactName: byPhone.get(u.phone) || '' })),
    });
  } catch (e) {
    console.error('[TÉLÉPHONE] contacts :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Chercher quelqu'un par son numéro
router.get('/lookup', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensurePhone();
    const phone = normPhone(req.query.q);
    if (!phone) return res.status(400).json({ error: 'Numéro invalide.' });
    if (tooMany(me, 20)) return res.status(429).json({ error: 'Trop de recherches, réessaie dans une heure.' });
    const u = await db('users').where({ phone, phone_discoverable: true }).first('id', 'username', 'profilePicture');
    res.json({ user: u || null });
  } catch (e) {
    console.error('[TÉLÉPHONE] recherche :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
module.exports.normPhone = normPhone;
module.exports.looksLikePhone = looksLikePhone;
module.exports.ensurePhone = ensurePhone;
