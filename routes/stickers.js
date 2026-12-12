// ONVM — stickers : chacun crée ses stickers (photo détourée, ronde, carrée)
// et peut garder ceux qu'il reçoit.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('stickers'))) {
        await db.schema.createTable('stickers', (t) => {
          t.increments('id');
          t.integer('user_id').notNullable().index();
          t.string('url', 600).notNullable();
          t.integer('creator_id').nullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.unique(['user_id', 'url']);
        });
      }
    })().catch((error) => { ready = null; throw error; });
  }
  return ready;
}

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !process.env.JWT_SECRET) return null;
  try { return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null; } catch { return null; }
}

// Un sticker est une image Cloudinary d'ONVM, rangée dans le dossier des stickers
function validSticker(url) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME;
  const re = new RegExp(`^https://res\\.cloudinary\\.com/${cloud || '[^/]+'}/image/upload/`);
  return re.test(String(url || '')) && String(url).length <= 600;
}

router.get('/mine', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const rows = await db('stickers').where({ user_id: userId }).orderBy('id', 'desc').limit(300);
    return res.json(rows.map((r) => ({ id: r.id, url: r.url, mine: !r.creator_id || r.creator_id === userId })));
  } catch {
    return res.json([]);
  }
});

router.post('/', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  const url = String(req.body?.url || '');
  if (!validSticker(url)) return res.status(400).json({ error: 'Image de sticker invalide.' });
  try {
    await ensure();
    const [{ n }] = await db('stickers').where({ user_id: userId }).count('* as n');
    if (Number(n) >= 300) return res.status(429).json({ error: 'Tu as déjà 300 stickers. Supprime-en quelques-uns.' });
    const creator = Number(req.body?.creatorId) || userId;
    const [row] = await db('stickers').insert({ user_id: userId, url, creator_id: creator })
      .onConflict(['user_id', 'url']).ignore().returning('*');
    return res.status(201).json(row ? { id: row.id, url: row.url } : { url });
  } catch (error) {
    console.error('[STICKERS]', error.message);
    return res.status(500).json({ error: 'Enregistrement impossible.' });
  }
});

router.delete('/:id', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  await ensure();
  await db('stickers').where({ id: Number(req.params.id), user_id: userId }).del();
  return res.json({ ok: true });
});

module.exports = router;
module.exports.validSticker = validSticker;
