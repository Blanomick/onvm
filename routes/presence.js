// Présence « en ligne » : chaque appli ouverte envoie un battement régulier.
// Quelqu'un est en ligne si son dernier battement date de moins de 90 secondes.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();
const ONLINE_MS = 60 * 1000;

let ready = null;
function ensure() {
  if (!ready) {
    ready = db.schema.hasColumn('users', 'last_seen_at').then((has) =>
      has ? null : db.schema.alterTable('users', (t) => t.timestamp('last_seen_at', { useTz: true }).nullable())
    ).catch((error) => { ready = null; throw error; });
  }
  return ready;
}

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !process.env.JWT_SECRET) return null;
  try { return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null; } catch { return null; }
}

router.post('/ping', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const away = req.body?.away === true;
    if (!away) {
      // Retour après une longue absence : ses amis reçoivent un petit mot
      const prev = await db('users').where({ id: userId }).first('last_seen_at').catch(() => null);
      if (prev?.last_seen_at) require('./notifPlus').maybeComeback(userId, prev.last_seen_at);
    }
    // « away » = l'appli passe en arrière-plan : on le marque hors ligne tout de suite
    await db('users').where({ id: userId }).update({
      last_seen_at: away ? db.raw("NOW() - INTERVAL '2 minutes'") : db.fn.now(),
    });
    return res.json({ ok: true });
  } catch (error) {
    console.error('[PRÉSENCE]', error.message);
    return res.status(500).json({ error: 'Présence indisponible.' });
  }
});

// GET /api/presence?ids=1,2,3
router.get('/', async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 100);
  if (!ids.length) return res.json({});
  try {
    await ensure();
    const rows = await db('users').whereIn('id', ids).select('id', 'last_seen_at');
    const now = Date.now();
    const out = {};
    rows.forEach((row) => {
      const seen = row.last_seen_at ? new Date(row.last_seen_at).getTime() : null;
      out[row.id] = {
        online: Boolean(seen && now - seen < ONLINE_MS),
        lastSeen: seen ? new Date(Math.min(seen, now)).toISOString() : null,
      };
    });
    return res.json(out);
  } catch (error) {
    console.error('[PRÉSENCE]', error.message);
    return res.status(500).json({ error: 'Présence indisponible.' });
  }
});

module.exports = router;
