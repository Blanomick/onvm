// ONVM — section commentaires nouvelle génération :
// tri (top, récents, amis, créateur), j'aime, réactions emoji, épinglé,
// « aimé par l'auteur », top fans, réponses, GIF, direct (socket.io).
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();
const REACTIONS = ['❤️', '😂', '🔥', '😮', '👏', '😢', '😍', '🙏', '💯', '😭', '🤣', '👀'];

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      const cols = await db('commentaires').columnInfo();
      if (!cols.piece) {
        // « Répondre avec un morceau de photo » : où se trouve le morceau dans la photo d'origine
        await db.schema.alterTable('commentaires', (t) => t.jsonb('piece').nullable());
      }
      if (!cols.parent_id || !cols.pinned) {
        await db.schema.alterTable('commentaires', (t) => {
          if (!cols.parent_id) t.integer('parent_id').nullable().index();
          if (!cols.pinned) t.boolean('pinned').notNullable().defaultTo(false);
        });
      }
      if (!(await db.schema.hasTable('comment_likes'))) {
        await db.schema.createTable('comment_likes', (t) => {
          t.increments('id');
          t.integer('comment_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.unique(['comment_id', 'user_id']);
        });
      }
      if (!(await db.schema.hasTable('comment_reactions'))) {
        await db.schema.createTable('comment_reactions', (t) => {
          t.increments('id');
          t.integer('comment_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.string('emoji', 16).notNullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.unique(['comment_id', 'user_id']);
        });
      }
    })().catch((error) => { ready = null; throw error; });
  }
  return ready;
}

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (token && process.env.JWT_SECRET) {
    try {
      const id = Number(jwt.verify(token, process.env.JWT_SECRET)?.id);
      if (id) return id;
    } catch { /* jeton invalide : on retombe sur userId */ }
  }
  return Number(req.body?.userId || req.query?.userId) || null;
}

// --- Direct : qui regarde, qui écrit, nouveaux commentaires -------------
let ioRef = null;
const room = (pubId) => `comments:${pubId}`;
function viewers(pubId) {
  return ioRef?.sockets?.adapter?.rooms?.get(room(pubId))?.size || 0;
}
function emit(pubId, event, payload) {
  if (ioRef) ioRef.to(room(pubId)).emit(event, { publicationId: Number(pubId), ...payload });
}
function attachSockets(io) {
  ioRef = io;
  io.on('connection', (socket) => {
    socket.on('comments:join', ({ publicationId } = {}) => {
      const id = Number(publicationId);
      if (!id) return;
      socket.join(room(id));
      emit(id, 'comments:viewers', { count: viewers(id) });
    });
    socket.on('comments:leave', ({ publicationId } = {}) => {
      const id = Number(publicationId);
      if (!id) return;
      socket.leave(room(id));
      emit(id, 'comments:viewers', { count: viewers(id) });
    });
    socket.on('comments:typing', ({ publicationId, username, userId } = {}) => {
      const id = Number(publicationId);
      if (!id || !username) return;
      socket.to(room(id)).emit('comments:typing', {
        publicationId: id, userId, username: String(username).slice(0, 40),
      });
    });
    socket.on('disconnecting', () => {
      for (const r of socket.rooms) {
        if (String(r).startsWith('comments:')) {
          const id = Number(String(r).slice(9));
          setTimeout(() => emit(id, 'comments:viewers', { count: viewers(id) }), 50);
        }
      }
    });
  });
}

// --- Lecture ------------------------------------------------------------
async function topFans(authorId) {
  if (!authorId) return new Set();
  const rows = await db('commentaires as c')
    .join('publications as p', 'p.id', 'c.publicationId')
    .where('p.userId', authorId)
    .whereNot('c.userId', authorId)
    .groupBy('c.userId')
    .select('c.userId')
    .count('* as n')
    .orderBy('n', 'desc')
    .limit(5)
    .catch(() => []);
  return new Set(rows.filter((r) => Number(r.n) >= 3).map((r) => Number(r.userId)));
}

async function loadComments(pubId, viewerId, sort) {
  await ensure();
  const pub = await db('publications').select('id', 'userId').where({ id: pubId }).first();
  if (!pub) return null;
  const authorId = Number(pub.userId);

  const rows = await db('commentaires as c')
    .leftJoin('users as u', 'u.id', 'c.userId')
    .where('c.publicationId', pubId)
    .select('c.*', 'u.username', 'u.profilePicture')
    .orderBy('c.created_at', 'asc');
  const ids = rows.map((r) => r.id);

  const [likes, reacts, legacy, fans, follows] = await Promise.all([
    ids.length ? db('comment_likes').whereIn('comment_id', ids).select('comment_id', 'user_id') : [],
    ids.length ? db('comment_reactions').whereIn('comment_id', ids).select('comment_id', 'user_id', 'emoji') : [],
    ids.length
      ? db('replies as r').leftJoin('users as u', 'u.id', 'r.userId').whereIn('r.commentId', ids)
        .select('r.*', 'u.username', 'u.profilePicture').catch(() => [])
      : [],
    topFans(authorId),
    viewerId
      ? db('follows').where('followerId', viewerId).pluck('followingId').catch(() => [])
      : [],
  ]);
  const friends = new Set((follows || []).map(Number));

  const byId = new Map();
  const shape = (r, legacyReply = false) => {
    const id = legacyReply ? `r${r.id}` : r.id;
    const userId = Number(r.userId);
    const c = {
      id,
      legacy: legacyReply,
      userId,
      username: r.username || 'Membre ONVM',
      profilePicture: r.profilePicture || null,
      comment: legacyReply ? r.reply : r.comment,
      media: legacyReply ? null : r.media,
      created_at: r.created_at,
      parentId: legacyReply ? r.commentId : r.parent_id || null,
      pinned: !!r.pinned,
      isAuthor: userId === authorId,
      isTopFan: fans.has(userId),
      isFriend: friends.has(userId),
      likeCount: 0,
      likedByMe: false,
      authorLiked: false,
      reactions: {},
      myReaction: null,
      replies: [],
    };
    byId.set(String(id), c);
    return c;
  };
  rows.forEach((r) => shape(r));
  legacy.forEach((r) => shape(r, true));

  likes.forEach(({ comment_id: cid, user_id: uid }) => {
    const c = byId.get(String(cid));
    if (!c) return;
    c.likeCount += 1;
    if (Number(uid) === viewerId) c.likedByMe = true;
    if (Number(uid) === authorId && c.userId !== authorId) c.authorLiked = true;
  });
  reacts.forEach(({ comment_id: cid, user_id: uid, emoji }) => {
    const c = byId.get(String(cid));
    if (!c) return;
    c.reactions[emoji] = (c.reactions[emoji] || 0) + 1;
    if (Number(uid) === viewerId) c.myReaction = emoji;
  });

  const top = [];
  for (const c of byId.values()) {
    const parent = c.parentId ? byId.get(String(c.parentId)) : null;
    if (parent && !parent.parentId) parent.replies.push(c);
    else if (parent) {
      // réponse à une réponse : on la range sous le commentaire principal
      let root = parent;
      while (root.parentId && byId.get(String(root.parentId))) root = byId.get(String(root.parentId));
      root.replies.push(c);
    } else top.push(c);
  }
  const score = (c) => {
    const reacts = Object.values(c.reactions).reduce((a, b) => a + b, 0);
    const ageH = (Date.now() - new Date(c.created_at).getTime()) / 3.6e6;
    return (c.likeCount * 2 + reacts + c.replies.length * 3 + (c.authorLiked ? 8 : 0) + (c.isFriend ? 4 : 0) + 1)
      / Math.pow(ageH + 2, 0.6);
  };
  top.forEach((c) => c.replies.sort((a, b) => new Date(a.created_at) - new Date(b.created_at)));

  let list = top;
  if (sort === 'recent') list = [...top].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  else if (sort === 'friends') {
    list = top.filter((c) => c.isFriend || c.userId === viewerId)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  } else if (sort === 'creator') {
    list = top.filter((c) => c.isAuthor || c.authorLiked || c.replies.some((r) => r.isAuthor));
  } else list = [...top].sort((a, b) => score(b) - score(a));
  list = [...list.filter((c) => c.pinned), ...list.filter((c) => !c.pinned)];

  return { authorId, total: byId.size, viewers: viewers(pubId), comments: list };
}

router.get('/:publicationId', async (req, res) => {
  try {
    const data = await loadComments(Number(req.params.publicationId), me(req), String(req.query.sort || 'top'));
    if (!data) return res.status(404).json({ error: 'Publication introuvable.' });
    return res.json({ ...data, reactions: REACTIONS, gif: !!(process.env.GIPHY_API_KEY || process.env.TENOR_API_KEY) });
  } catch (error) {
    console.error('[COMMENTAIRES+]', error.message);
    return res.status(500).json({ error: 'Commentaires indisponibles.' });
  }
});

// --- Actions -------------------------------------------------------------
async function commentOf(id) {
  await ensure();
  return db('commentaires').where({ id: Number(id) }).first();
}

router.post('/c/:id/like', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Connecte-toi.' });
  try {
    const c = await commentOf(req.params.id);
    if (!c) return res.status(404).json({ error: 'Commentaire introuvable.' });
    const done = await db('comment_likes').where({ comment_id: c.id, user_id: userId }).del();
    if (!done) {
      await db('comment_likes').insert({ comment_id: c.id, user_id: userId }).onConflict(['comment_id', 'user_id']).ignore();
      if (Number(c.userId) !== userId) {
        db('notifications').insert({
          user_id: c.userId, actor_id: userId, type: 'like_comment', entity_type: 'comment',
          entity_id: c.id, metadata: { publication_id: Number(c.publicationId), snippet: (c.comment || '').slice(0, 120) },
        }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
      }
    }
    const [{ n }] = await db('comment_likes').where({ comment_id: c.id }).count('* as n');
    emit(c.publicationId, 'comments:update', { commentId: c.id });
    return res.json({ liked: !done, likeCount: Number(n) });
  } catch (error) {
    console.error('[COMMENTAIRES+ like]', error.message);
    return res.status(500).json({ error: 'Action impossible.' });
  }
});

router.post('/c/:id/react', async (req, res) => {
  const userId = me(req);
  const emoji = String(req.body?.emoji || '').slice(0, 16);
  if (!userId) return res.status(401).json({ error: 'Connecte-toi.' });
  try {
    const c = await commentOf(req.params.id);
    if (!c) return res.status(404).json({ error: 'Commentaire introuvable.' });
    const old = await db('comment_reactions').where({ comment_id: c.id, user_id: userId }).first();
    await db('comment_reactions').where({ comment_id: c.id, user_id: userId }).del();
    let mine = null;
    if (emoji && (!old || old.emoji !== emoji)) {
      await db('comment_reactions').insert({ comment_id: c.id, user_id: userId, emoji });
      mine = emoji;
      if (Number(c.userId) !== userId) {
        db('notifications').insert({
          user_id: c.userId, actor_id: userId, type: 'react_comment', entity_type: 'comment',
          entity_id: c.id, metadata: { emoji, publication_id: Number(c.publicationId), snippet: (c.comment || '').slice(0, 120) },
        }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
      }
    }
    const rows = await db('comment_reactions').where({ comment_id: c.id }).groupBy('emoji').select('emoji').count('* as n');
    const reactions = Object.fromEntries(rows.map((r) => [r.emoji, Number(r.n)]));
    emit(c.publicationId, 'comments:update', { commentId: c.id });
    return res.json({ myReaction: mine, reactions });
  } catch (error) {
    console.error('[COMMENTAIRES+ react]', error.message);
    return res.status(500).json({ error: 'Action impossible.' });
  }
});

router.get('/c/:id/reactors', async (req, res) => {
  try {
    await ensure();
    const id = Number(req.params.id);
    const [reacts, likes] = await Promise.all([
      db('comment_reactions as r').join('users as u', 'u.id', 'r.user_id').where('r.comment_id', id)
        .select('u.id', 'u.username', 'u.profilePicture', 'r.emoji').orderBy('r.created_at', 'desc'),
      db('comment_likes as l').join('users as u', 'u.id', 'l.user_id').where('l.comment_id', id)
        .select('u.id', 'u.username', 'u.profilePicture').orderBy('l.created_at', 'desc'),
    ]);
    return res.json([...reacts, ...likes.map((l) => ({ ...l, emoji: '♥' }))]);
  } catch (error) {
    return res.status(500).json({ error: 'Liste indisponible.' });
  }
});

router.post('/c/:id/pin', async (req, res) => {
  const userId = me(req);
  try {
    const c = await commentOf(req.params.id);
    if (!c) return res.status(404).json({ error: 'Commentaire introuvable.' });
    const pub = await db('publications').select('userId').where({ id: c.publicationId }).first();
    if (!userId || Number(pub?.userId) !== userId) return res.status(403).json({ error: 'Seul l’auteur peut épingler.' });
    const pinned = !c.pinned;
    await db('commentaires').where({ publicationId: c.publicationId }).update({ pinned: false });
    if (pinned) await db('commentaires').where({ id: c.id }).update({ pinned: true });
    emit(c.publicationId, 'comments:update', { commentId: c.id });
    return res.json({ pinned });
  } catch (error) {
    console.error('[COMMENTAIRES+ pin]', error.message);
    return res.status(500).json({ error: 'Action impossible.' });
  }
});

router.delete('/c/:id', async (req, res) => {
  const userId = me(req);
  try {
    const c = await commentOf(req.params.id);
    if (!c) return res.status(404).json({ error: 'Commentaire introuvable.' });
    const pub = await db('publications').select('userId').where({ id: c.publicationId }).first();
    if (!userId || (Number(c.userId) !== userId && Number(pub?.userId) !== userId)) {
      return res.status(403).json({ error: 'Tu ne peux pas supprimer ce commentaire.' });
    }
    const ids = [c.id, ...(await db('commentaires').where({ parent_id: c.id }).pluck('id'))];
    await db('comment_likes').whereIn('comment_id', ids).del();
    await db('comment_reactions').whereIn('comment_id', ids).del();
    await db('replies').whereIn('commentId', ids).del().catch(() => {});
    await db('commentaires').whereIn('id', ids).del();
    emit(c.publicationId, 'comments:update', { removed: c.id });
    return res.json({ ok: true });
  } catch (error) {
    console.error('[COMMENTAIRES+ delete]', error.message);
    return res.status(500).json({ error: 'Suppression impossible.' });
  }
});

// --- Suggestions pour « @ » : tes abonnements d'abord, puis tout ONVM --
router.get('/mention/search', async (req, res) => {
  const q = String(req.query.q || '').trim().replace(/^@/, '').slice(0, 30);
  const viewerId = me(req);
  try {
    const follows = viewerId
      ? await db('follows').where('followerId', viewerId).pluck('followingId').catch(() => [])
      : [];
    let query = db('users').select('id', 'username', 'profilePicture').limit(8);
    if (q) query = query.where('username', 'ILIKE', `${q.replace(/[%_]/g, '')}%`);
    else if (follows.length) query = query.whereIn('id', follows);
    else return res.json([]);
    if (follows.length) query = query.orderByRaw(`CASE WHEN id = ANY(?) THEN 0 ELSE 1 END`, [follows.map(Number)]);
    const rows = await query.orderBy('username');
    const set = new Set(follows.map(Number));
    return res.json(rows.map((u) => ({ ...u, followed: set.has(Number(u.id)) })));
  } catch (error) {
    return res.json([]);
  }
});

// --- GIF (GIPHY ou Tenor, si une clé est configurée sur Render) -----------
router.get('/gif/search', async (req, res) => {
  const q = String(req.query.q || '').slice(0, 80);
  try {
    if (process.env.GIPHY_API_KEY) {
      const url = q
        ? `https://api.giphy.com/v1/gifs/search?api_key=${process.env.GIPHY_API_KEY}&q=${encodeURIComponent(q)}&limit=24&rating=pg-13&lang=fr`
        : `https://api.giphy.com/v1/gifs/trending?api_key=${process.env.GIPHY_API_KEY}&limit=24&rating=pg-13`;
      const data = await (await fetch(url)).json();
      return res.json((data.data || []).map((g) => ({
        id: g.id,
        preview: g.images?.fixed_width_small?.url || g.images?.fixed_width?.url,
        url: g.images?.fixed_width?.url || g.images?.original?.url,
      })));
    }
    if (process.env.TENOR_API_KEY) {
      const base = q ? 'search' : 'featured';
      const data = await (await fetch(`https://tenor.googleapis.com/v2/${base}?key=${process.env.TENOR_API_KEY}&q=${encodeURIComponent(q)}&limit=24&contentfilter=medium&media_filter=tinygif,gif&locale=fr_FR`)).json();
      return res.json((data.results || []).map((g) => ({
        id: g.id, preview: g.media_formats?.tinygif?.url, url: g.media_formats?.gif?.url || g.media_formats?.tinygif?.url,
      })));
    }
    return res.json([]);
  } catch (error) {
    return res.status(502).json({ error: 'GIF indisponibles.' });
  }
});

module.exports = router;
module.exports.ensure = ensure;
module.exports.emit = emit;
module.exports.attachSockets = attachSockets;
