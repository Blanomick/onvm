// ONVM — stories, niveau supérieur :
// qui a vu (réactions, réponses, vues répétées), stickers interactifs
// (question, sondage, curseur) et stories « À la une » sur le profil.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

function me(req) {
  const token = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  try {
    return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

function requireUser(req, res, next) {
  req.userId = me(req) || Number(req.body?.userId) || null;
  if (!req.userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  return next();
}

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (await db.schema.hasTable('story_views')) {
        if (!(await db.schema.hasColumn('story_views', 'times'))) {
          await db.schema.alterTable('story_views', (t) => t.integer('times').notNullable().defaultTo(1));
        }
        if (!(await db.schema.hasColumn('story_views', 'last_at'))) {
          await db.schema.alterTable('story_views', (t) => t.timestamp('last_at').nullable());
        }
      }
      if (!(await db.schema.hasTable('story_reactions'))) {
        await db.schema.createTable('story_reactions', (t) => {
          t.increments('id').primary();
          t.integer('story_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.string('emoji', 16).nullable();
          t.text('reply').nullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
        });
      }
      // Emoji collé sur la story (position en %) et réponse vocale
      for (const [column, build] of [
        ['x', (t) => t.float('x').nullable()],
        ['y', (t) => t.float('y').nullable()],
        ['voice_url', (t) => t.text('voice_url').nullable()],
        ['duration', (t) => t.integer('duration').nullable()],
      ]) {
        if (!(await db.schema.hasColumn('story_reactions', column))) {
          await db.schema.alterTable('story_reactions', build);
        }
      }
      if (!(await db.schema.hasTable('story_answers'))) {
        await db.schema.createTable('story_answers', (t) => {
          t.increments('id').primary();
          t.integer('story_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.string('overlay_id', 40).notNullable();
          t.string('kind', 12).notNullable();
          t.text('value').notNullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
          t.unique(['story_id', 'user_id', 'overlay_id']);
        });
      }
      if (!(await db.schema.hasTable('story_highlights'))) {
        await db.schema.createTable('story_highlights', (t) => {
          t.increments('id').primary();
          t.integer('user_id').notNullable().index();
          t.string('title', 30).notNullable();
          t.string('emoji', 16).nullable();
          t.string('color', 20).nullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
        });
      }
      if (!(await db.schema.hasTable('story_highlight_items'))) {
        await db.schema.createTable('story_highlight_items', (t) => {
          t.integer('highlight_id').notNullable();
          t.integer('story_id').notNullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
          t.primary(['highlight_id', 'story_id']);
        });
      }
    })().catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

router.use((req, res, next) => {
  ensure().then(() => next(), (error) => {
    console.error('[STORIES+] tables :', error.message);
    next();
  });
});

const ownStory = async (storyId, userId) => {
  const story = await db('stories').where({ id: storyId }).first();
  return story && Number(story.userId) === Number(userId) ? story : null;
};

/* ---------- Vue (compte les vues répétées) ---------- */
router.post('/:storyId/seen', requireUser, async (req, res) => {
  try {
    const storyId = Number(req.params.storyId);
    const story = await db('stories').where({ id: storyId }).first();
    if (!story) return res.status(404).json({ error: 'Story introuvable' });
    if (Number(story.userId) !== req.userId) {
      const row = await db('story_views').where({ story_id: storyId, user_id: req.userId }).first();
      if (row) {
        await db('story_views').where({ id: row.id }).update({ times: (row.times || 1) + 1, last_at: new Date() });
      } else {
        await db('story_views').insert({ story_id: storyId, user_id: req.userId, last_at: new Date() });
      }
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('[STORIES+] vue :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/* ---------- Réaction ou réponse d'un spectateur (le message privé part à côté) ---------- */
router.post('/:storyId/react', requireUser, async (req, res) => {
  try {
    const emoji = req.body?.emoji ? String(req.body.emoji).slice(0, 16) : null;
    const reply = req.body?.reply ? String(req.body.reply).trim().slice(0, 500) : null;
    const voiceUrl = /^https:\/\//.test(String(req.body?.voice_url || '')) ? String(req.body.voice_url).slice(0, 600) : null;
    if (!emoji && !reply && !voiceUrl) return res.status(400).json({ error: 'Rien à envoyer.' });
    const pos = (v) => (Number.isFinite(Number(v)) ? Math.min(100, Math.max(0, Number(v))) : null);
    await db('story_reactions').insert({
      story_id: Number(req.params.storyId),
      user_id: req.userId,
      emoji,
      reply,
      x: emoji ? pos(req.body?.x) : null,
      y: emoji ? pos(req.body?.y) : null,
      voice_url: voiceUrl,
      duration: voiceUrl ? Math.min(600, Math.max(0, Math.round(Number(req.body?.duration) || 0))) : null,
    });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('[STORIES+] réaction :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/* ---------- Qui a vu ma story (propriétaire seulement) ---------- */
router.get('/:storyId/insights', requireUser, async (req, res) => {
  try {
    const story = await ownStory(req.params.storyId, req.userId);
    if (!story) return res.status(403).json({ error: 'Ce n’est pas ta story.' });
    const [views, reactions, close] = await Promise.all([
      db('story_views')
        .leftJoin('users', 'story_views.user_id', 'users.id')
        .where('story_views.story_id', story.id)
        .select('users.id', 'users.username', 'users.profilePicture', 'story_views.created_at', 'story_views.times', 'story_views.last_at'),
      db('story_reactions').where({ story_id: story.id }).orderBy('created_at', 'desc'),
      db('close_friends').where({ user_id: req.userId }).pluck('friend_id').catch(() => []),
    ]);
    const closeSet = new Set(close.map(Number));
    const byUser = new Map();
    for (const r of reactions) {
      const entry = byUser.get(r.user_id) || { emojis: [], replies: [] };
      if (r.emoji) entry.emojis.push(r.emoji);
      if (r.reply) entry.replies.push(r.reply);
      byUser.set(r.user_id, entry);
    }
    const people = views
      .map((v) => ({
        id: v.id,
        username: v.username,
        profilePicture: v.profilePicture,
        at: v.last_at || v.created_at,
        times: v.times || 1,
        close: closeSet.has(Number(v.id)),
        emoji: byUser.get(v.id)?.emojis[0] || null,
        reply: byUser.get(v.id)?.replies[0] || null,
      }))
      .sort((a, b) => new Date(b.at) - new Date(a.at));
    const names = new Map();
    const ids = [...new Set(reactions.map((r) => r.user_id))];
    if (ids.length) {
      (await db('users').whereIn('id', ids).select('id', 'username', 'profilePicture')).forEach((u) => names.set(u.id, u));
    }
    const stuck = reactions
      .filter((r) => r.emoji && r.x != null && r.y != null)
      .map((r) => ({ id: r.id, emoji: r.emoji, x: r.x, y: r.y, username: names.get(r.user_id)?.username || '' }));
    const voices = reactions
      .filter((r) => r.voice_url)
      .map((r) => ({
        id: r.id,
        url: r.voice_url,
        duration: r.duration || 0,
        at: r.created_at,
        username: names.get(r.user_id)?.username || '',
        profilePicture: names.get(r.user_id)?.profilePicture || null,
      }));
    res.json({
      counts: {
        views: views.length,
        reactions: reactions.filter((r) => r.emoji).length,
        replies: reactions.filter((r) => r.reply).length,
        stuck: stuck.length,
        voices: voices.length,
      },
      people,
      stuck,
      voices,
    });
  } catch (error) {
    console.error('[STORIES+] insights :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/* ---------- Stickers interactifs ---------- */
function overlaysOf(story) {
  const raw = story?.overlays;
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    return JSON.parse(raw) || [];
  } catch {
    return [];
  }
}

router.post('/:storyId/answer', requireUser, async (req, res) => {
  try {
    const story = await db('stories').where({ id: Number(req.params.storyId) }).first();
    if (!story) return res.status(404).json({ error: 'Story introuvable' });
    const overlay = overlaysOf(story).find((o) => o.id === String(req.body?.overlayId || ''));
    if (!overlay || !['question', 'poll', 'slider'].includes(overlay.kind)) {
      return res.status(400).json({ error: 'Sticker introuvable.' });
    }
    let value = String(req.body?.value ?? '').trim();
    const pollCount = Array.isArray(overlay.options) && overlay.options.length ? Math.min(overlay.options.length, 10) : 2;
    if (overlay.kind === 'poll' && !(/^\d+$/.test(value) && Number(value) < pollCount)) return res.status(400).json({ error: 'Choix invalide.' });
    if (overlay.kind === 'slider') value = String(Math.max(0, Math.min(100, Math.round(Number(value) || 0))));
    if (overlay.kind === 'question') value = value.slice(0, 300);
    if (!value) return res.status(400).json({ error: 'Réponse vide.' });
    await db('story_answers')
      .insert({ story_id: story.id, user_id: req.userId, overlay_id: overlay.id, kind: overlay.kind, value })
      .onConflict(['story_id', 'user_id', 'overlay_id'])
      .merge({ value, created_at: new Date() });
    res.json(await results(story, req.userId));
  } catch (error) {
    console.error('[STORIES+] réponse sticker :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

async function results(story, viewer) {
  const rows = await db('story_answers')
    .leftJoin('users', 'story_answers.user_id', 'users.id')
    .where('story_answers.story_id', story.id)
    .select('story_answers.*', 'users.username', 'users.profilePicture')
    .orderBy('story_answers.created_at', 'desc');
  const owner = Number(story.userId) === Number(viewer);
  const out = {};
  for (const overlay of overlaysOf(story)) {
    if (!['question', 'poll', 'slider'].includes(overlay.kind)) continue;
    const mine = rows.filter((r) => r.overlay_id === overlay.id);
    const entry = { kind: overlay.kind, total: mine.length, mine: mine.find((r) => Number(r.user_id) === Number(viewer))?.value ?? null };
    if (overlay.kind === 'poll') entry.counts = (Array.isArray(overlay.options) && overlay.options.length ? overlay.options : [0, 1]).map((_, i) => mine.filter((r) => r.value === String(i)).length);
    if (overlay.kind === 'slider') entry.average = mine.length ? Math.round(mine.reduce((s, r) => s + Number(r.value), 0) / mine.length) : null;
    if (owner) {
      entry.answers = mine.slice(0, 200).map((r) => ({ userId: r.user_id, username: r.username, profilePicture: r.profilePicture, value: r.value, at: r.created_at }));
    }
    out[overlay.id] = entry;
  }
  return out;
}

router.get('/:storyId/answers', async (req, res) => {
  try {
    const story = await db('stories').where({ id: Number(req.params.storyId) }).first();
    if (!story) return res.status(404).json({ error: 'Story introuvable' });
    res.json(await results(story, me(req) || Number(req.query.viewer) || null));
  } catch (error) {
    console.error('[STORIES+] résultats :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

/* ---------- À la une ---------- */
router.get('/highlights/user/:userId', async (req, res) => {
  try {
    const highlights = await db('story_highlights').where({ user_id: Number(req.params.userId) }).orderBy('created_at', 'asc');
    if (!highlights.length) return res.json([]);
    const items = await db('story_highlight_items')
      .join('stories', 'stories.id', 'story_highlight_items.story_id')
      .whereIn('story_highlight_items.highlight_id', highlights.map((h) => h.id))
      .select('stories.*', 'story_highlight_items.highlight_id')
      .orderBy('stories.created_at', 'asc');
    res.json(
      highlights
        .map((h) => ({ ...h, stories: items.filter((s) => s.highlight_id === h.id) }))
        .filter((h) => h.stories.length)
    );
  } catch (error) {
    console.error('[STORIES+] à la une :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/highlights/mine', requireUser, async (req, res) => {
  try {
    const highlights = await db('story_highlights').where({ user_id: req.userId }).orderBy('created_at', 'asc');
    res.json(highlights);
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/highlights', requireUser, async (req, res) => {
  try {
    const story = await ownStory(Number(req.body?.storyId), req.userId);
    if (!story) return res.status(403).json({ error: 'Ce n’est pas ta story.' });
    let highlightId = Number(req.body?.highlightId) || null;
    if (highlightId) {
      const h = await db('story_highlights').where({ id: highlightId, user_id: req.userId }).first();
      if (!h) return res.status(404).json({ error: 'À la une introuvable.' });
    } else {
      const title = String(req.body?.title || '').trim().slice(0, 30);
      if (!title) return res.status(400).json({ error: 'Donne un nom.' });
      const [row] = await db('story_highlights')
        .insert({ user_id: req.userId, title, emoji: String(req.body?.emoji || '⭐').slice(0, 16), color: String(req.body?.color || 'violet').slice(0, 20) })
        .returning('id');
      highlightId = row?.id ?? row;
    }
    await db('story_highlight_items').insert({ highlight_id: highlightId, story_id: story.id }).onConflict(['highlight_id', 'story_id']).ignore();
    res.status(201).json({ ok: true, highlightId });
  } catch (error) {
    console.error('[STORIES+] ajouter à la une :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/highlights/:id', requireUser, async (req, res) => {
  try {
    const h = await db('story_highlights').where({ id: Number(req.params.id), user_id: req.userId }).first();
    if (!h) return res.status(404).json({ error: 'À la une introuvable.' });
    const storyId = Number(req.query.storyId) || null;
    if (storyId) {
      await db('story_highlight_items').where({ highlight_id: h.id, story_id: storyId }).del();
    } else {
      await db('story_highlight_items').where({ highlight_id: h.id }).del();
      await db('story_highlights').where({ id: h.id }).del();
    }
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
