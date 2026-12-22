// Notifications ONVM, version « humaine » :
// - alertes douces quand un ami publie une story ou son moment, revient sur ONVM ;
// - réglages par personne (types, amis proches seulement, heures calmes, sourdine) ;
// - page admin pour créer et programmer des notifications.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

/* ------------------------------------------------------------------ */
/* Tables                                                              */
/* ------------------------------------------------------------------ */
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('notif_prefs'))) {
        await db.schema.createTable('notif_prefs', (t) => {
          t.integer('user_id').primary();
          t.boolean('stories').notNullable().defaultTo(true);
          t.boolean('close_only').notNullable().defaultTo(false);
          t.boolean('messages').notNullable().defaultTo(true);
          t.boolean('likes').notNullable().defaultTo(true);
          t.boolean('friends').notNullable().defaultTo(true); // retours, nouveaux abonnés
          t.boolean('digest').notNullable().defaultTo(true);
          t.boolean('quiet').notNullable().defaultTo(false);
          t.integer('quiet_from').notNullable().defaultTo(22);
          t.integer('quiet_to').notNullable().defaultTo(7);
          t.string('sound', 10).notNullable().defaultTo('onvm');
          t.timestamp('updated_at', { useTz: true }).defaultTo(db.fn.now());
        });
      }
      if (!(await db.schema.hasTable('notif_mutes'))) {
        await db.schema.createTable('notif_mutes', (t) => {
          t.integer('user_id').notNullable();
          t.integer('actor_id').notNullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.primary(['user_id', 'actor_id']);
        });
      }
      if (!(await db.schema.hasTable('admin_broadcasts'))) {
        await db.schema.createTable('admin_broadcasts', (t) => {
          t.increments('id').primary();
          t.integer('created_by');
          t.string('title', 120).notNullable();
          t.string('body', 300).notNullable();
          t.string('link', 200);
          t.jsonb('target').notNullable();
          t.timestamp('scheduled_at', { useTz: true });
          t.timestamp('sent_at', { useTz: true });
          t.integer('sent_count').defaultTo(0);
          t.string('status', 12).notNullable().defaultTo('pending'); // pending | sending | sent | cancelled
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
        });
      }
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

/* ------------------------------------------------------------------ */
/* Les mots d'ONVM : plusieurs phrases douces par situation             */
/* ------------------------------------------------------------------ */
const PHRASES = {
  friend_story: [
    (n) => `${n} a posté une story. Va voir ce qu’elle prépare 👀`,
    (n) => `${n} vient de mettre une story, ça a l’air sympa !`,
    (n) => `${n} a partagé un bout de sa journée 💜`,
    (n) => `Nouvelle story de ${n}. Un petit coucou lui ferait plaisir 😊`,
    (n) => `${n} a quelque chose à te montrer en story ✨`,
  ],
  friend_moment: [
    (n) => `${n} vient de partager un moment ✨ Passe lui faire un coucou.`,
    (n) => `${n} a capturé son moment du jour. Et toi, tu fais quoi ?`,
    (n) => `Le moment de ${n} est là. On dirait que sa journée se passe bien ☀️`,
    (n) => `${n} a posté son moment. Viens voir avant qu’il ne file 🏃`,
  ],
  friend_back: [
    (n) => `Ça fait plaisir ! ${n} est de retour sur ONVM 👋`,
    (n) => `${n} est revenu(e) sur ONVM. Dis-lui bonjour !`,
    (n) => `Ça faisait longtemps : ${n} est de nouveau là 💜`,
  ],
};
const lastPick = new Map();
function phrase(kind, name) {
  const list = PHRASES[kind] || [(n) => `${n} a du nouveau pour toi`];
  let i = Math.floor(Math.random() * list.length);
  const key = `${kind}`;
  if (list.length > 1 && lastPick.get(key) === i) i = (i + 1) % list.length; // jamais deux fois d'affilée
  lastPick.set(key, i);
  return list[i](name || 'Ton ami');
}

/* ------------------------------------------------------------------ */
/* Réglages                                                            */
/* ------------------------------------------------------------------ */
const DEFAULTS = { stories: true, close_only: false, messages: true, likes: true, friends: true, digest: true, quiet: false, quiet_from: 22, quiet_to: 7, sound: 'onvm' };

async function prefsOf(userIds) {
  await ensure();
  const rows = userIds.length ? await db('notif_prefs').whereIn('user_id', userIds) : [];
  const map = new Map(rows.map((r) => [Number(r.user_id), { ...DEFAULTS, ...r }]));
  userIds.forEach((id) => { if (!map.has(Number(id))) map.set(Number(id), { ...DEFAULTS }); });
  return map;
}

const CATEGORY = {
  message: 'messages', group_join_request: 'messages', group_join_accepted: 'messages',
  like_publication: 'likes', like_comment: 'likes', react_comment: 'likes', like_story: 'likes', retweet_publication: 'likes',
  friend_story: 'stories', friend_moment: 'stories',
  friend_back: 'friends', follow: 'friends', referral_join: 'friends',
  digest: 'digest',
  photo_piece: 'likes',
};

// Heure en Côte d'Ivoire = UTC
function inQuiet(p, date = new Date()) {
  if (!p.quiet) return false;
  const h = date.getUTCHours();
  return p.quiet_from > p.quiet_to ? h >= p.quiet_from || h < p.quiet_to : h >= p.quiet_from && h < p.quiet_to;
}

// Utilisé par push.js : faut-il faire sonner le téléphone pour cette notification ?
async function pushFilter(rows) {
  try {
    await ensure();
    const users = [...new Set(rows.map((r) => Number(r.user_id)))];
    const prefs = await prefsOf(users);
    const mutes = users.length
      ? await db('notif_mutes').whereIn('user_id', users).select('user_id', 'actor_id')
      : [];
    const muted = new Set(mutes.map((m) => `${m.user_id}:${m.actor_id}`));
    return (row) => {
      if (row.type === 'admin' || row.type === 'call') return true;
      const p = prefs.get(Number(row.user_id)) || DEFAULTS;
      if (row.actor_id && muted.has(`${row.user_id}:${row.actor_id}`)) return false;
      const cat = CATEGORY[row.type];
      if (cat && p[cat] === false) return false;
      if (inQuiet(p)) return false; // reste visible dans l'appli, mais ne sonne pas
      return true;
    };
  } catch (e) {
    console.warn('[NOTIF+] filtre :', e.message);
    return () => true;
  }
}

/* ------------------------------------------------------------------ */
/* Un ami publie : alerte douce à ses abonnés                           */
/* ------------------------------------------------------------------ */
async function notifyFollowers(actorId, kind, entityType, entityId, restrictTo = null) {
  try {
    await ensure();
    actorId = Number(actorId);
    const actor = await db('users').where({ id: actorId }).first('id', 'username');
    if (!actor) return;
    let followers = (await db('follows').where({ followingId: actorId }).limit(5000).pluck('followerId')).map(Number);
    followers = followers.filter((id) => id && id !== actorId);
    if (restrictTo) { const r = new Set(restrictTo.map(Number)); followers = followers.filter((id) => r.has(id)); }
    if (!followers.length) return;

    const prefs = await prefsOf(followers);
    const cat = CATEGORY[kind];
    followers = followers.filter((id) => prefs.get(id)?.[cat] !== false);

    // « Seulement mes amis proches » : ceux qui m'ont mis dans leurs amis proches
    const closeOnly = followers.filter((id) => prefs.get(id)?.close_only);
    if (closeOnly.length) {
      const ok = new Set((await db('close_friends').whereIn('user_id', closeOnly).where({ friend_id: actorId }).pluck('user_id').catch(() => [])).map(Number));
      followers = followers.filter((id) => !prefs.get(id)?.close_only || ok.has(id));
    }
    const muted = new Set((await db('notif_mutes').where({ actor_id: actorId }).whereIn('user_id', followers).pluck('user_id')).map(Number));
    followers = followers.filter((id) => !muted.has(id));

    // Une même personne ne t'alerte pas plus d'une fois toutes les 3 heures
    const recent = new Set((await db('notifications')
      .whereIn('user_id', followers)
      .where({ actor_id: actorId })
      .whereIn('type', ['friend_story', 'friend_moment', 'friend_back'])
      .where('created_at', '>', db.raw("NOW() - INTERVAL '3 hours'"))
      .pluck('user_id')).map(Number));
    followers = followers.filter((id) => !recent.has(id));
    if (!followers.length) return;

    const rows = followers.map((uid) => ({
      user_id: uid,
      actor_id: actorId,
      type: kind,
      entity_type: entityType,
      entity_id: entityId ? Number(entityId) : null,
      metadata: { text: phrase(kind, actor.username) },
    }));
    for (let i = 0; i < rows.length; i += 500) {
      await db('notifications').insert(rows.slice(i, i + 500)).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore();
    }
  } catch (e) {
    console.warn('[NOTIF+] abonnés :', e.message);
  }
}

// Retour après au moins 14 jours d'absence : on prévient seulement les amis (abonnés mutuels)
async function maybeComeback(userId, lastSeenAt) {
  try {
    if (!lastSeenAt || Date.now() - new Date(lastSeenAt).getTime() < 14 * 86400000) return;
    const mutual = await db('follows as a')
      .join('follows as b', function () { this.on('a.followerId', 'b.followingId').andOn('a.followingId', 'b.followerId'); })
      .where('a.followingId', Number(userId))
      .pluck('a.followerId');
    if (!mutual.length) return;
    await notifyFollowersSubset(userId, mutual.map(Number));
  } catch (e) {
    console.warn('[NOTIF+] retour :', e.message);
  }
}
async function notifyFollowersSubset(actorId, ids) {
  const actor = await db('users').where({ id: actorId }).first('username');
  const prefs = await prefsOf(ids);
  const rows = ids.filter((id) => prefs.get(id)?.friends !== false).map((uid) => ({
    user_id: uid, actor_id: Number(actorId), type: 'friend_back', entity_type: 'user', entity_id: Number(actorId),
    metadata: { text: phrase('friend_back', actor?.username) },
  }));
  if (rows.length) await db('notifications').insert(rows).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => undefined);
}

/* ------------------------------------------------------------------ */
/* Routes : réglages et sourdine                                        */
/* ------------------------------------------------------------------ */
router.get('/prefs', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    const p = (await prefsOf([me])).get(me);
    const mutes = await db('notif_mutes as m').join('users as u', 'u.id', 'm.actor_id')
      .where('m.user_id', me).select('u.id', 'u.username', 'u.profilePicture');
    const { user_id, updated_at, ...prefs } = p;
    res.json({ prefs, mutes });
  } catch (e) {
    console.error('[NOTIF+] prefs :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/prefs', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const b = req.body || {};
    const patch = {};
    ['stories', 'close_only', 'messages', 'likes', 'friends', 'digest', 'quiet'].forEach((k) => { if (typeof b[k] === 'boolean') patch[k] = b[k]; });
    ['quiet_from', 'quiet_to'].forEach((k) => { const v = Number(b[k]); if (Number.isInteger(v) && v >= 0 && v <= 23) patch[k] = v; });
    if (['onvm', 'doux', 'muet'].includes(b.sound)) patch.sound = b.sound;
    await db('notif_prefs').insert({ user_id: me, ...patch, updated_at: db.fn.now() }).onConflict('user_id').merge({ ...patch, updated_at: db.fn.now() });
    const p = (await prefsOf([me])).get(me);
    const { user_id, updated_at, ...prefs } = p;
    res.json({ prefs });
  } catch (e) {
    console.error('[NOTIF+] maj prefs :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/mute/:actorId', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const actor = Number(req.params.actorId);
    if (!actor || actor === me) return res.status(400).json({ error: 'Personne invalide.' });
    if (req.body?.mute === false) await db('notif_mutes').where({ user_id: me, actor_id: actor }).del();
    else await db('notif_mutes').insert({ user_id: me, actor_id: actor }).onConflict(['user_id', 'actor_id']).ignore();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.post('/read-all', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  await db('notifications').where({ user_id: me }).update({ is_read: true }).catch(() => undefined);
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Admin : créer une notification                                       */
/* ------------------------------------------------------------------ */
const { isAdmin } = require('./premium');
const LINKS = { home: '/', moment: '/moment', story: '/create-story', premium: '/premium', invite: '/invite', videos: '/videos', notifications: '/notifications' };

async function joinedCol() {
  const cols = await db('users').columnInfo();
  return cols.created_at ? 'created_at' : cols.joined_at ? 'joined_at' : null;
}

async function audience(target) {
  const t = target || {};
  let q = db('users').select('users.id');
  if (t.type === 'commune' && t.value) q = q.whereRaw('LOWER(users.commune) = ?', [String(t.value).toLowerCase()]);
  else if (t.type === 'new') {
    const col = await joinedCol();
    if (col) q = q.where(`users.${col}`, '>', db.raw("NOW() - INTERVAL '7 days'"));
  } else if (t.type === 'premium') {
    q = q.join('premium_subs as ps', 'ps.user_id', 'users.id').where('ps.expires_at', '>', db.fn.now());
  } else if (t.type === 'inactive') {
    q = q.where((w) => w.whereNull('users.last_seen_at').orWhere('users.last_seen_at', '<', db.raw("NOW() - INTERVAL '7 days'")));
  } else if (t.type === 'user') {
    q = q.whereRaw('LOWER(users.username) = ?', [String(t.value || '').replace(/^@/, '').toLowerCase()]);
  }
  return (await q.limit(200000)).map((r) => Number(r.id));
}

function cleanBroadcast(b) {
  const title = String(b.title || '').trim().slice(0, 120);
  const body = String(b.body || '').trim().slice(0, 300);
  const link = LINKS[b.link] ? b.link : 'home';
  const types = ['all', 'commune', 'new', 'premium', 'inactive', 'user'];
  const target = { type: types.includes(b.target?.type) ? b.target.type : 'all', value: String(b.target?.value || '').slice(0, 60) };
  return { title, body, link, target };
}

async function deliver(bc, onlyUserIds) {
  const ids = onlyUserIds || (await audience(bc.target));
  const rows = ids.map((uid) => ({
    user_id: uid,
    actor_id: uid, // comme le résumé du matin : pas d'expéditeur affiché
    type: 'admin',
    entity_type: 'broadcast',
    entity_id: onlyUserIds ? null : bc.id,
    metadata: { title: bc.title, text: bc.body, link: LINKS[bc.link] || '/', broadcast_id: onlyUserIds ? null : bc.id, test: Boolean(onlyUserIds) },
  }));
  for (let i = 0; i < rows.length; i += 500) await db('notifications').insert(rows.slice(i, i + 500));
  return rows.length;
}

async function adminOnly(req, res) {
  const me = tokenUser(req);
  if (!me || !(await isAdmin(me))) {
    res.status(403).json({ error: 'Réservé à l’administration ONVM.' });
    return null;
  }
  await ensure();
  return me;
}

router.post('/admin/estimate', async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  try {
    const { target } = cleanBroadcast(req.body || {});
    res.json({ count: (await audience(target)).length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/send', async (req, res) => {
  const me = await adminOnly(req, res);
  if (!me) return;
  try {
    const b = cleanBroadcast(req.body || {});
    if (!b.title || !b.body) return res.status(400).json({ error: 'Il faut un titre et un message.' });
    if (req.body?.test) {
      await deliver(b, [me]);
      return res.json({ ok: true, test: true });
    }
    let when = req.body?.scheduledAt ? new Date(req.body.scheduledAt) : null;
    if (when && (Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 30000)) when = null;
    const [bc] = await db('admin_broadcasts').insert({
      created_by: me, title: b.title, body: b.body, link: b.link, target: JSON.stringify(b.target), scheduled_at: when,
      status: 'pending',
    }).returning('*');
    if (!when) await runBroadcast(bc.id);
    const fresh = await db('admin_broadcasts').where({ id: bc.id }).first();
    res.json({ ok: true, broadcast: fresh });
  } catch (e) {
    console.error('[NOTIF+] envoi admin :', e.message);
    res.status(500).json({ error: 'Envoi impossible.' });
  }
});

router.get('/admin/history', async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  try {
    const list = await db('admin_broadcasts').orderBy('id', 'desc').limit(50);
    const ids = list.map((b) => b.id);
    const opened = ids.length
      ? await db('notifications').where({ type: 'admin', entity_type: 'broadcast' }).whereIn('entity_id', ids).where('is_read', true)
          .groupBy('entity_id').select('entity_id').count('* as n')
      : [];
    const om = new Map(opened.map((o) => [Number(o.entity_id), Number(o.n)]));
    res.json({ list: list.map((b) => ({ ...b, opened: om.get(b.id) || 0 })) });
  } catch (e) {
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/admin/:id', async (req, res) => {
  if (!(await adminOnly(req, res))) return;
  await db('admin_broadcasts').where({ id: Number(req.params.id), status: 'pending' }).update({ status: 'cancelled' });
  res.json({ ok: true });
});

async function runBroadcast(id) {
  const [bc] = await db('admin_broadcasts').where({ id, status: 'pending' }).update({ status: 'sending' }).returning('*');
  if (!bc) return;
  try {
    const target = typeof bc.target === 'string' ? JSON.parse(bc.target) : bc.target;
    const n = await deliver({ ...bc, target });
    await db('admin_broadcasts').where({ id }).update({ status: 'sent', sent_at: db.fn.now(), sent_count: n });
  } catch (e) {
    console.error('[NOTIF+] diffusion :', e.message);
    await db('admin_broadcasts').where({ id }).update({ status: 'pending' });
  }
}

// Notifications programmées
setInterval(async () => {
  try {
    await ensure();
    const due = await db('admin_broadcasts').where({ status: 'pending' }).whereNotNull('scheduled_at').where('scheduled_at', '<=', db.fn.now()).pluck('id');
    for (const id of due) await runBroadcast(id);
  } catch { /* base pas prête */ }
}, 30000).unref?.();

module.exports = router;
module.exports.pushFilter = pushFilter;
module.exports.notifyFollowers = notifyFollowers;
module.exports.maybeComeback = maybeComeback;
module.exports.ensureNotifPlus = ensure;
