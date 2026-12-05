// ONVM — traductions de l'appli proposées et votées par les membres
// (baoulé, bété, sénoufo… et corrections des autres langues).
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();
const CODE = /^[a-z]{2,12}$/;
const MIN_VOTES = 2; // l'auteur + au moins une autre personne

function me(req) {
  const token = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
  try {
    return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('lang_suggestions'))) {
        await db.schema.createTable('lang_suggestions', (t) => {
          t.increments('id').primary();
          t.string('lang', 12).notNullable().index();
          t.string('source', 300).notNullable();
          t.string('text', 300).notNullable();
          t.integer('user_id').notNullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
          t.unique(['lang', 'source', 'text']);
        });
      }
      if (!(await db.schema.hasTable('lang_votes'))) {
        await db.schema.createTable('lang_votes', (t) => {
          t.integer('suggestion_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.primary(['suggestion_id', 'user_id']);
        });
      }
    })().catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

async function ranked(lang, viewer) {
  const rows = await db('lang_suggestions')
    .leftJoin('lang_votes', 'lang_votes.suggestion_id', 'lang_suggestions.id')
    .leftJoin('users', 'users.id', 'lang_suggestions.user_id')
    .where('lang_suggestions.lang', lang)
    .groupBy('lang_suggestions.id', 'users.username')
    .select(
      'lang_suggestions.id',
      'lang_suggestions.source',
      'lang_suggestions.text',
      'users.username',
      db.raw('COUNT(lang_votes.user_id)::int AS votes'),
      db.raw('BOOL_OR(lang_votes.user_id = ?) AS mine', [viewer || 0])
    )
    .orderBy('votes', 'desc');
  return rows;
}

// Dictionnaire validé par la communauté (meilleure proposition par phrase)
router.get('/:lang', async (req, res) => {
  const lang = String(req.params.lang);
  if (!CODE.test(lang)) return res.status(400).json({ error: 'Langue invalide.' });
  try {
    await ensure();
    const rows = await ranked(lang, me(req));
    const dictionary = {};
    const proposed = new Set();
    for (const row of rows) {
      proposed.add(row.source);
      if (row.votes >= MIN_VOTES && !dictionary[row.source]) dictionary[row.source] = row.text;
    }
    res.set('Cache-Control', 'public, max-age=120');
    res.json({ lang, dictionary, validated: Object.keys(dictionary).length, proposed: proposed.size });
  } catch (error) {
    console.error('[LANG] dictionnaire :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Toutes les propositions (pour la page « Traduis ONVM »)
router.get('/:lang/suggestions', async (req, res) => {
  const lang = String(req.params.lang);
  if (!CODE.test(lang)) return res.status(400).json({ error: 'Langue invalide.' });
  try {
    await ensure();
    const rows = await ranked(lang, me(req));
    const bySource = {};
    for (const row of rows) (bySource[row.source] = bySource[row.source] || []).push(row);
    res.json(bySource);
  } catch (error) {
    console.error('[LANG] propositions :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/:lang/suggest', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  const lang = String(req.params.lang);
  const source = String(req.body?.source || '').trim().slice(0, 300);
  const text = String(req.body?.text || '').trim().slice(0, 300);
  if (!CODE.test(lang) || !source || !text) return res.status(400).json({ error: 'Proposition incomplète.' });
  try {
    await ensure();
    let row = await db('lang_suggestions').where({ lang, source, text }).first();
    if (!row) [row] = await db('lang_suggestions').insert({ lang, source, text, user_id: userId }).returning('*');
    await db('lang_votes').insert({ suggestion_id: row.id, user_id: userId }).onConflict(['suggestion_id', 'user_id']).ignore();
    res.status(201).json({ ok: true, id: row.id });
  } catch (error) {
    console.error('[LANG] proposer :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/vote/:id', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const id = Number(req.params.id);
    const existing = await db('lang_votes').where({ suggestion_id: id, user_id: userId }).first();
    if (existing) await db('lang_votes').where({ suggestion_id: id, user_id: userId }).del();
    else await db('lang_votes').insert({ suggestion_id: id, user_id: userId });
    res.json({ ok: true, voted: !existing });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
