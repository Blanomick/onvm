// ONVM — dico nouchi communautaire : les membres proposent des mots,
// la communauté vote. Les mots les mieux notés servent à la traduction.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('nouchi_words'))) {
        await db.schema.createTable('nouchi_words', (t) => {
          t.increments('id');
          t.string('word', 60).notNullable();
          t.string('meaning', 120).notNullable();
          t.string('example', 200).nullable();
          t.integer('user_id').nullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
        });
        await db.raw('CREATE UNIQUE INDEX IF NOT EXISTS nouchi_words_unq ON nouchi_words (LOWER(word), LOWER(meaning))');
      }
      if (!(await db.schema.hasTable('nouchi_votes'))) {
        await db.schema.createTable('nouchi_votes', (t) => {
          t.integer('word_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.unique(['word_id', 'user_id']);
        });
      }
    })().catch((error) => { ready = null; throw error; });
  }
  return ready;
}

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (token && process.env.JWT_SECRET) {
    try { return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null; } catch { return null; }
  }
  return null;
}

router.get('/', async (req, res) => {
  try {
    await ensure();
    const viewer = me(req);
    const q = String(req.query.q || '').trim().slice(0, 40);
    let query = db('nouchi_words as w')
      .leftJoin('users as u', 'u.id', 'w.user_id')
      .leftJoin('nouchi_votes as v', 'v.word_id', 'w.id')
      .groupBy('w.id', 'u.username')
      .select('w.id', 'w.word', 'w.meaning', 'w.example', 'w.created_at', 'u.username')
      .count('v.user_id as votes')
      .limit(Math.min(300, Number(req.query.limit) || 100));
    if (q) query = query.where((b) => b.where('w.word', 'ILIKE', `%${q}%`).orWhere('w.meaning', 'ILIKE', `%${q}%`));
    query = req.query.sort === 'new' ? query.orderBy('w.created_at', 'desc') : query.orderBy('votes', 'desc').orderBy('w.id', 'desc');
    const rows = await query;
    const mine = viewer
      ? new Set(await db('nouchi_votes').where({ user_id: viewer }).pluck('word_id'))
      : new Set();
    res.set('Cache-Control', 'no-store');
    return res.json(rows.map((r) => ({ ...r, votes: Number(r.votes), myVote: mine.has(r.id) })));
  } catch (error) {
    console.error('[NOUCHI]', error.message);
    return res.status(500).json({ error: 'Dico indisponible.' });
  }
});

router.post('/', async (req, res) => {
  const viewer = me(req);
  if (!viewer) return res.status(401).json({ error: 'Connecte-toi pour proposer un mot.' });
  const word = String(req.body?.word || '').trim().slice(0, 60);
  const meaning = String(req.body?.meaning || '').trim().slice(0, 120);
  const example = String(req.body?.example || '').trim().slice(0, 200) || null;
  if (word.length < 2 || meaning.length < 2) return res.status(400).json({ error: 'Écris le mot et son sens.' });
  try {
    await ensure();
    const [row] = await db('nouchi_words').insert({ word, meaning, example, user_id: viewer }).returning('id');
    const id = row?.id ?? row;
    await db('nouchi_votes').insert({ word_id: id, user_id: viewer }).onConflict(['word_id', 'user_id']).ignore();
    return res.status(201).json({ id });
  } catch (error) {
    if (String(error.message).includes('nouchi_words_unq')) return res.status(409).json({ error: 'Ce mot est déjà dans le dico.' });
    console.error('[NOUCHI ajout]', error.message);
    return res.status(500).json({ error: 'Ajout impossible.' });
  }
});

router.post('/:id/vote', async (req, res) => {
  const viewer = me(req);
  if (!viewer) return res.status(401).json({ error: 'Connecte-toi pour voter.' });
  try {
    await ensure();
    const id = Number(req.params.id);
    const removed = await db('nouchi_votes').where({ word_id: id, user_id: viewer }).del();
    if (!removed) await db('nouchi_votes').insert({ word_id: id, user_id: viewer }).onConflict(['word_id', 'user_id']).ignore();
    const [{ n }] = await db('nouchi_votes').where({ word_id: id }).count('* as n');
    return res.json({ myVote: !removed, votes: Number(n) });
  } catch (error) {
    return res.status(500).json({ error: 'Vote impossible.' });
  }
});

module.exports = router;
