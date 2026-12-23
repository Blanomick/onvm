// 👑 Pouvoirs des admins de cercle : rôles (admin / modérateur), sourdine,
// bannissement, mode annonce, règles à accepter, message de bienvenue.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

let ready = null;
function ensureAdmin() {
  if (!ready) {
    ready = (async () => {
      const g = await db('groups').columnInfo();
      const addG = [];
      if (!g.announce_only) addG.push((t) => t.boolean('announce_only').notNullable().defaultTo(false));
      if (!g.mods_can_post) addG.push((t) => t.boolean('mods_can_post').notNullable().defaultTo(true));
      if (!g.rules) addG.push((t) => t.jsonb('rules').nullable());
      if (!g.welcome_enabled) addG.push((t) => t.boolean('welcome_enabled').notNullable().defaultTo(false));
      if (!g.welcome_text) addG.push((t) => t.string('welcome_text', 300).nullable());
      for (const add of addG) await db.schema.alterTable('groups', add);
      const m = await db('group_members').columnInfo();
      if (!m.muted_until) await db.schema.alterTable('group_members', (t) => t.timestamp('muted_until', { useTz: true }).nullable());
      if (!m.rules_accepted_at) await db.schema.alterTable('group_members', (t) => t.timestamp('rules_accepted_at', { useTz: true }).nullable());
      if (!(await db.schema.hasTable('group_bans'))) {
        await db.schema.createTable('group_bans', (t) => {
          t.integer('group_id').notNullable();
          t.integer('user_id').notNullable();
          t.integer('banned_by');
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.primary(['group_id', 'user_id']);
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

const rulesOf = (group) => {
  const r = typeof group?.rules === 'string' ? (() => { try { return JSON.parse(group.rules); } catch { return []; } })() : group?.rules;
  return Array.isArray(r) ? r.filter((x) => typeof x === 'string' && x.trim()).slice(0, 10) : [];
};

// Rôle et droits de quelqu'un dans un cercle
async function perm(groupId, userId) {
  await ensureAdmin().catch(() => undefined);
  const group = await db('groups').where({ id: Number(groupId) }).first();
  if (!group || !userId) return { group, role: null };
  const member = await db('group_members').where({ group_id: group.id, user_id: Number(userId) }).first();
  const creator = Number(group.created_by) === Number(userId);
  const role = creator ? 'admin' : member ? (member.role === 'admin' || member.role === 'mod' ? member.role : 'member') : null;
  const mutedUntil = member?.muted_until && new Date(member.muted_until) > new Date() ? member.muted_until : null;
  const rules = rulesOf(group);
  const needsRules = role === 'member' && rules.length > 0 && !member?.rules_accepted_at;
  const announce = Boolean(group.announce_only);
  const canPost = Boolean(role) && !mutedUntil && !needsRules
    && (!announce || role === 'admin' || (role === 'mod' && group.mods_can_post !== false));
  return { group, member, role, creator, mutedUntil, needsRules, announce, canPost, rules };
}

const isStaff = (role) => role === 'admin' || role === 'mod';

async function systemMessage(req, group, userId, content, onlyFor = null) {
  try {
    const [row] = await db('messages')
      .insert({ group_id: group.id, user_id: userId, type: 'text', content, created_at: new Date(), metadata: JSON.stringify({ kind: 'system', ...(onlyFor ? { only_for: Number(onlyFor), welcome: true } : {}) }) })
      .returning(['id', 'group_id', 'user_id', 'type', 'content', 'created_at', 'metadata']);
    const payload = { ...row, sender_id: userId, reactions: [] };
    const room = req.io?.to(`chat:group_${group.id}`);
    if (!onlyFor) room?.emit('chat:message', payload);
    else {
      // Message personnel : seulement les appareils de la personne concernée
      const sockets = (await req.io?.in(`chat:group_${group.id}`).fetchSockets()) || [];
      sockets.filter((sk) => Number(sk.data?.userId) === Number(onlyFor)).forEach((sk) => sk.emit('chat:message', payload));
    }
  } catch (e) {
    console.warn('[cercle] message système :', e.message);
  }
}

// Un message personnel (bienvenue) n'est visible que par la personne concernée.
// Les anciens messages de bienvenue, envoyés à tout le cercle, sont masqués.
function visibleTo(query, userId) {
  return query.whereRaw(
    `(messages.metadata->>'only_for' IS NULL OR messages.metadata->>'only_for' = ?)
     AND NOT (COALESCE(messages.metadata->>'kind', '') = 'system' AND messages.metadata->>'only_for' IS NULL AND COALESCE(messages.content, '') LIKE '👋 %')`,
    [String(Number(userId) || 0)]
  );
}

// 👋 Message de bienvenue automatique (vu seulement par le nouveau membre)
async function welcome(req, groupId, userId) {
  try {
    await ensureAdmin();
    const group = await db('groups').where({ id: Number(groupId) }).first();
    if (!group?.welcome_enabled) return false;
    const u = await db('users').where({ id: userId }).first('username');
    const text = String(group.welcome_text || 'Bienvenue {prénom} dans le cercle 💜').replace(/\{pr[ée]nom\}/gi, u?.username || 'toi');
    await systemMessage(req, group, Number(group.created_by) || userId, `👋 ${text}`, userId);
    return true;
  } catch {
    return false;
  }
}

async function isBanned(groupId, userId) {
  await ensureAdmin().catch(() => undefined);
  return Boolean(await db('group_bans').where({ group_id: Number(groupId), user_id: Number(userId) }).first().catch(() => null));
}

/* ------------------------- Routes ------------------------- */

// Réglages (admins)
router.put('/:groupId/settings', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    const p = await perm(req.params.groupId, me);
    if (!p.group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (p.role !== 'admin') return res.status(403).json({ error: 'Réservé aux admins.' });
    const b = req.body || {};
    const patch = {};
    if (typeof b.announce_only === 'boolean') patch.announce_only = b.announce_only;
    if (typeof b.mods_can_post === 'boolean') patch.mods_can_post = b.mods_can_post;
    if (typeof b.welcome_enabled === 'boolean') patch.welcome_enabled = b.welcome_enabled;
    if (typeof b.welcome_text === 'string') patch.welcome_text = b.welcome_text.trim().slice(0, 300) || null;
    if (Array.isArray(b.rules)) {
      const rules = b.rules.map((r) => String(r || '').trim().slice(0, 200)).filter(Boolean).slice(0, 10);
      patch.rules = JSON.stringify(rules);
      // Nouvelles règles : tout le monde les relit
      await db('group_members').where({ group_id: p.group.id }).update({ rules_accepted_at: null });
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'Rien à modifier.' });
    await db('groups').where({ id: p.group.id }).update(patch);
    if ('announce_only' in patch && patch.announce_only !== Boolean(p.group.announce_only)) {
      await systemMessage(req, p.group, me, patch.announce_only ? '📣 Mode annonce activé : seuls les admins écrivent.' : '💬 Tout le monde peut de nouveau écrire.');
    }
    req.io?.to(`chat:group_${p.group.id}`).emit('group:settings', { groupId: p.group.id });
    res.json({ ok: true });
  } catch (e) {
    console.error('[cercle] réglages :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Nommer admin / modérateur / membre
router.post('/:groupId/members/:userId/role', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    const p = await perm(req.params.groupId, me);
    if (p.role !== 'admin') return res.status(403).json({ error: 'Seuls les admins changent les rôles.' });
    const target = Number(req.params.userId);
    const role = ['admin', 'mod', 'member'].includes(req.body?.role) ? req.body.role : null;
    if (!role) return res.status(400).json({ error: 'Rôle invalide.' });
    if (Number(p.group.created_by) === target) return res.status(403).json({ error: 'Le créateur reste admin.' });
    const n = await db('group_members').where({ group_id: p.group.id, user_id: target }).update({ role });
    if (!n) return res.status(404).json({ error: 'Cette personne n’est pas dans le cercle.' });
    if (role !== 'member') {
      await db('notifications').insert({
        user_id: target, actor_id: me, type: 'group_role', entity_type: 'group', entity_id: p.group.id,
        metadata: { group_id: p.group.id, group_name: p.group.name, role },
      }).catch(() => undefined);
    }
    res.json({ ok: true, role });
  } catch (e) {
    console.error('[cercle] rôle :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Sourdine (admins et modérateurs)
router.post('/:groupId/members/:userId/mute', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    const p = await perm(req.params.groupId, me);
    if (!isStaff(p.role)) return res.status(403).json({ error: 'Réservé aux admins et modérateurs.' });
    const target = Number(req.params.userId);
    const t = await perm(p.group.id, target);
    if (!t.role) return res.status(404).json({ error: 'Cette personne n’est pas dans le cercle.' });
    if (t.role === 'admin' || (t.role === 'mod' && p.role !== 'admin')) return res.status(403).json({ error: 'Tu ne peux pas mettre cette personne en sourdine.' });
    const minutes = [0, 60, 1440, 10080].includes(Number(req.body?.minutes)) ? Number(req.body.minutes) : 60;
    const until = minutes ? new Date(Date.now() + minutes * 60000) : null;
    await db('group_members').where({ group_id: p.group.id, user_id: target }).update({ muted_until: until });
    const u = await db('users').where({ id: target }).first('username');
    const label = minutes === 60 ? '1 h' : minutes === 1440 ? '24 h' : '7 jours';
    await systemMessage(req, p.group, me, minutes ? `🔇 ${u?.username || 'Un membre'} est en sourdine pendant ${label}` : `🔊 ${u?.username || 'Un membre'} peut de nouveau écrire`);
    req.io?.to(`chat:group_${p.group.id}`).emit('group:settings', { groupId: p.group.id });
    res.json({ ok: true, muted_until: until });
  } catch (e) {
    console.error('[cercle] sourdine :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Bannir (admins) : retiré en silence et ne peut plus revenir
router.post('/:groupId/members/:userId/ban', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    const p = await perm(req.params.groupId, me);
    if (p.role !== 'admin') return res.status(403).json({ error: 'Seuls les admins peuvent bannir.' });
    const target = Number(req.params.userId);
    if (target === me || Number(p.group.created_by) === target) return res.status(403).json({ error: 'Impossible de bannir cette personne.' });
    await db('group_bans').insert({ group_id: p.group.id, user_id: target, banned_by: me }).onConflict(['group_id', 'user_id']).ignore();
    await db('group_members').where({ group_id: p.group.id, user_id: target }).del();
    await db('group_join_requests').where({ group_id: p.group.id, user_id: target }).del().catch(() => undefined);
    await db('notifications').where({ user_id: target }).whereRaw("metadata->>'group_id' = ?", [String(p.group.id)]).del().catch(() => undefined);
    try {
      const sockets = await req.io?.in(`chat:group_${p.group.id}`).fetchSockets();
      (sockets || []).filter((sk) => Number(sk.data?.userId) === target).forEach((sk) => { sk.emit('group:gone', { groupId: p.group.id }); sk.leave(`chat:group_${p.group.id}`); });
    } catch { /* ignore */ }
    res.json({ ok: true });
  } catch (e) {
    console.error('[cercle] bannir :', e.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.get('/:groupId/bans', async (req, res) => {
  const me = tokenUser(req);
  const p = await perm(req.params.groupId, me).catch(() => ({}));
  if (p.role !== 'admin') return res.status(403).json({ error: 'Réservé aux admins.' });
  const list = await db('group_bans as b').join('users as u', 'u.id', 'b.user_id').where('b.group_id', p.group.id)
    .select('u.id', 'u.username', 'u.profilePicture', 'b.created_at').orderBy('b.created_at', 'desc');
  res.json({ list });
});

router.delete('/:groupId/bans/:userId', async (req, res) => {
  const me = tokenUser(req);
  const p = await perm(req.params.groupId, me).catch(() => ({}));
  if (p.role !== 'admin') return res.status(403).json({ error: 'Réservé aux admins.' });
  await db('group_bans').where({ group_id: p.group.id, user_id: Number(req.params.userId) }).del();
  res.json({ ok: true });
});

// Accepter les règles (nouveau membre)
router.post('/:groupId/accept-rules', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  await ensureAdmin().catch(() => undefined);
  await db('group_members').where({ group_id: Number(req.params.groupId), user_id: me }).update({ rules_accepted_at: db.fn.now() });
  res.json({ ok: true });
});

module.exports = router;
module.exports.perm = perm;
module.exports.visibleTo = visibleTo;
module.exports.welcome = welcome;
module.exports.isBanned = isBanned;
module.exports.isStaff = isStaff;
module.exports.ensureAdmin = ensureAdmin;
