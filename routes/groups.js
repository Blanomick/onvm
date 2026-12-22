const express = require('express');
const router = express.Router();
const db = require('../db');

// 🔥 TEST ROUTE (IMPORTANT)
router.get('/test', (req, res) => {
  res.json({ message: 'groups route OK' });
});

// 🔥 CREER GROUPE
router.post('/', async (req, res) => {
  try {
    const { name, description, created_by } = req.body;

    if (!name || !created_by) {
      return res.status(400).json({ error: 'Nom et créateur requis' });
    }

    const [group] = await db('groups')
      .insert({
        name,
        description,
        created_by,
      })
      .returning('*');

    // 🔥 Ajouter créateur comme admin
    await db('group_members').insert({
      group_id: group.id,
      user_id: created_by,
      role: 'admin',
    });

    res.status(201).json(group);

  } catch (err) {
    console.error('[ERREUR] Création groupe :', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 🔥 AJOUT MEMBRE (membre du cercle ; admin seulement si le cercle est privé)
router.post('/:groupId/add-member', async (req, res) => {
  try {
    await ensurePrivacy();
    const { groupId } = req.params;
    const { user_id } = req.body;
    if (!user_id) return res.status(400).json({ error: 'user_id requis' });
    const actor = tokenUser(req);
    if (!actor) return res.status(401).json({ error: 'Reconnecte-toi.' });
    const { group, role } = await roleOf(groupId, actor);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (!role) return res.status(403).json({ error: 'Tu ne fais pas partie de ce cercle.' });
    if (group.is_private && role !== 'admin') return res.status(403).json({ error: 'Cercle privé : seuls les admins ajoutent des membres.' });
    if (await require('./groupAdmin').isBanned(group.id, user_id)) return res.status(403).json({ error: 'Cette personne a été bannie de ce cercle.' });
    await db('group_members').insert({ group_id: group.id, user_id, role: 'member' }).onConflict().ignore();
    require('./groupAdmin').welcome(req, group.id, user_id);
    await db('group_join_requests').where({ group_id: group.id, user_id }).del().catch(() => {});
    res.json({ success: true });
  } catch (err) {
    console.error('[ERREUR] Ajout membre :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 🔥 GET MEMBRES
router.get('/:groupId/members', async (req, res) => {
  try {
    const { groupId } = req.params;

    const members = await db('group_members')
      .join('users', 'group_members.user_id', 'users.id')
      .where('group_members.group_id', groupId)
      .select('users.id', 'users.username', 'users.profilePicture');

    res.json(members);

  } catch (err) {
    console.error('[ERREUR] Membres groupe :', err);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ----- Infos du cercle, modification, départ -----
const jwt = require('jsonwebtoken');

function tokenUser(req) {
  const token = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
  try {
    return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

async function ensurePhotoColumn() {
  if (!(await db.schema.hasColumn('groups', 'profile_photo'))) {
    await db.schema.alterTable('groups', (t) => t.text('profile_photo').nullable());
  }
}

// 🔒 Cercles privés : colonne + demandes pour rejoindre
let privacyReady = null;
function ensurePrivacy() {
  if (!privacyReady) {
    privacyReady = (async () => {
      if (!(await db.schema.hasColumn('groups', 'is_private'))) {
        await db.schema.alterTable('groups', (t) => t.boolean('is_private').notNullable().defaultTo(false));
      }
      if (!(await db.schema.hasTable('group_join_requests'))) {
        await db.schema.createTable('group_join_requests', (t) => {
          t.increments('id');
          t.integer('group_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.unique(['group_id', 'user_id']);
        });
      }
    })().catch((e) => { privacyReady = null; throw e; });
  }
  return privacyReady;
}

// Retire en silence les connexions temps réel d'un membre retiré
async function kickSockets(io, groupId, userId) {
  try {
    if (!io) return;
    const room = `chat:group_${groupId}`;
    const sockets = await io.in(room).fetchSockets();
    sockets.filter((sk) => Number(sk.data?.userId) === Number(userId)).forEach((sk) => {
      // Signal discret à son appli : le cercle disparaît de son écran
      sk.emit('group:gone', { groupId: Number(groupId) });
      sk.leave(room);
    });
  } catch (e) {
    console.warn('[cercle] sortie silencieuse :', e.message);
  }
}

async function roleOf(groupId, userId) {
  const group = await db('groups').where({ id: groupId }).first();
  if (!group) return { group: null, role: null };
  if (Number(group.created_by) === Number(userId)) return { group, role: 'admin' };
  const member = await db('group_members').where({ group_id: groupId, user_id: userId }).first();
  return { group, role: member ? member.role || 'member' : null };
}

router.get('/:groupId/info', async (req, res) => {
  try {
    await ensurePhotoColumn().catch(() => undefined);
    await ensurePrivacy().catch(() => undefined);
    const userId = tokenUser(req) || Number(req.query.userId) || null;
    const { group, role } = await roleOf(req.params.groupId, userId);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (!role) return res.status(404).json({ error: 'Cercle introuvable', gone: true });
    const ga = require('./groupAdmin');
    const pm = await ga.perm(group.id, userId).catch(() => ({}));
    const members = await db('group_members')
      .join('users', 'group_members.user_id', 'users.id')
      .where('group_members.group_id', group.id)
      .select('users.id', 'users.username', 'users.profilePicture', 'group_members.role', 'group_members.muted_until');
    res.json({
      id: group.id,
      name: group.name,
      description: group.description || '',
      profile_photo: group.profile_photo || null,
      created_by: group.created_by,
      created_at: group.created_at,
      myRole: role,
      is_private: Boolean(group.is_private),
      requests: role === 'admin' && group.is_private
        ? await db('group_join_requests as r').join('users as u', 'u.id', 'r.user_id').where('r.group_id', group.id)
          .select('u.id', 'u.username', 'u.profilePicture', 'r.created_at').orderBy('r.created_at', 'desc').catch(() => [])
        : [],
      members: members.map((m) => ({
        ...m,
        role: Number(m.id) === Number(group.created_by) ? 'admin' : (m.role === 'admin' || m.role === 'mod' ? m.role : 'member'),
        muted_until: m.muted_until && new Date(m.muted_until) > new Date() ? m.muted_until : null,
      })),
      // 👑 Pouvoirs des admins
      announce_only: Boolean(pm.group?.announce_only),
      mods_can_post: pm.group?.mods_can_post !== false,
      rules: pm.rules || [],
      welcome_enabled: Boolean(pm.group?.welcome_enabled),
      welcome_text: pm.group?.welcome_text || '',
      me: { role: pm.role || role, canPost: pm.canPost !== false, mutedUntil: pm.mutedUntil || null, needsRules: Boolean(pm.needsRules) },
    });
  } catch (err) {
    console.error('[ERREUR] Infos cercle :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/:groupId', async (req, res) => {
  try {
    await ensurePhotoColumn();
    const userId = tokenUser(req);
    if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
    const { group, role } = await roleOf(req.params.groupId, userId);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (role !== 'admin') return res.status(403).json({ error: 'Seuls les admins modifient le cercle.' });

    const patch = {};
    if (typeof req.body.name === 'string' && req.body.name.trim()) patch.name = req.body.name.trim().slice(0, 60);
    if (typeof req.body.description === 'string') patch.description = req.body.description.trim().slice(0, 300);
    if (req.body.profile_photo !== undefined) {
      const value = String(req.body.profile_photo || '');
      patch.profile_photo = /^https:\/\//i.test(value) ? value : null;
    }
    if (typeof req.body.is_private === 'boolean') {
      await ensurePrivacy();
      patch.is_private = req.body.is_private;
    }
    if (!Object.keys(patch).length) return res.status(400).json({ error: 'Rien à modifier.' });
    await db('groups').where({ id: group.id }).update(patch);
    res.json({ ...group, ...patch });
  } catch (err) {
    console.error('[ERREUR] Modifier cercle :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Retirer un membre (admin) ou quitter le cercle (soi-même)
router.delete('/:groupId/members/:userId', async (req, res) => {
  try {
    const actor = tokenUser(req);
    if (!actor) return res.status(401).json({ error: 'Reconnecte-toi.' });
    const target = Number(req.params.userId);
    const { group, role } = await roleOf(req.params.groupId, actor);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (actor !== target && role !== 'admin') return res.status(403).json({ error: 'Action réservée aux admins.' });
    if (Number(group.created_by) === target && actor !== target) {
      return res.status(403).json({ error: 'Le créateur ne peut pas être retiré.' });
    }
    // Retrait silencieux : aucun message dans le cercle, aucune notification
    await db('group_members').where({ group_id: group.id, user_id: target }).del();
    await db('notifications').where({ user_id: target }).whereRaw("metadata->>'group_id' = ?", [String(group.id)]).del().catch(() => {});
    await kickSockets(req.io, group.id, target);
    res.json({ ok: true, silent: true });
  } catch (err) {
    console.error('[ERREUR] Retirer membre :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ----- Lien d'invitation d'un cercle : https://.../c/<code> -----
const crypto = require('crypto');
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://onv.netlify.app').replace(/\/+$/, '');

async function ensureInviteColumn() {
  if (!(await db.schema.hasColumn('groups', 'invite_code'))) {
    await db.schema.alterTable('groups', (t) => t.string('invite_code', 32).nullable().unique());
  }
}

function newInviteCode() {
  return crypto.randomBytes(9).toString('base64').replace(/[^a-zA-Z0-9]/g, '').slice(0, 10);
}

async function inviteFor(group) {
  let code = group.invite_code;
  if (!code) {
    code = newInviteCode();
    await db('groups').where({ id: group.id }).update({ invite_code: code });
  }
  return { code, url: `${FRONTEND_URL}/c/${code}` };
}

// Aperçu public d'une invitation (visible avant de rejoindre)
router.get('/join/:code', async (req, res) => {
  try {
    await ensureInviteColumn();
    await ensurePhotoColumn().catch(() => undefined);
    await ensurePrivacy().catch(() => undefined);
    const group = await db('groups').where({ invite_code: String(req.params.code) }).first();
    if (!group) return res.status(404).json({ error: 'Ce lien d’invitation n’est plus valable.' });
    const members = await db('group_members')
      .join('users', 'group_members.user_id', 'users.id')
      .where('group_members.group_id', group.id)
      .select('users.id', 'users.username', 'users.profilePicture')
      .limit(200);
    const userId = tokenUser(req);
    res.json({
      id: group.id,
      name: group.name,
      description: group.description || '',
      profile_photo: group.profile_photo || null,
      membersCount: members.length,
      // cercle privé : on ne montre pas qui est dedans avant d'être accepté
      members: group.is_private ? [] : members.slice(0, 6),
      isPrivate: Boolean(group.is_private),
      requested: Boolean(userId && group.is_private && await db('group_join_requests').where({ group_id: group.id, user_id: userId }).first().catch(() => null)),
      isMember: Boolean(userId && (members.some((m) => Number(m.id) === userId) || Number(group.created_by) === userId)),
    });
  } catch (err) {
    console.error('[ERREUR] Aperçu invitation :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Rejoindre un cercle avec le lien
router.post('/join/:code', async (req, res) => {
  try {
    const userId = tokenUser(req);
    if (!userId) return res.status(401).json({ error: 'Connecte-toi pour rejoindre ce cercle.' });
    await ensureInviteColumn();
    const group = await db('groups').where({ invite_code: String(req.params.code) }).first();
    if (!group) return res.status(404).json({ error: 'Ce lien d’invitation n’est plus valable.' });
    const already = await db('group_members').where({ group_id: group.id, user_id: userId }).first();
    if (!already && await require('./groupAdmin').isBanned(group.id, userId)) {
      return res.status(403).json({ error: 'Tu ne peux plus rejoindre ce cercle.' });
    }
    // 🔒 Cercle privé : une demande, que les admins acceptent ou refusent
    await ensurePrivacy().catch(() => undefined);
    if (!already && Number(group.created_by) !== userId && group.is_private) {
      await db('group_join_requests').insert({ group_id: group.id, user_id: userId }).onConflict(['group_id', 'user_id']).ignore();
      const admins = await db('group_members').where({ group_id: group.id, role: 'admin' }).pluck('user_id');
      const ids = [...new Set([Number(group.created_by), ...admins.map(Number)])];
      for (const admin of ids) {
        await db('notifications').insert({
          user_id: admin, actor_id: userId, type: 'group_join_request', entity_type: 'group', entity_id: group.id,
          metadata: { group_id: group.id, group_name: group.name },
        }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
      }
      return res.json({ ok: true, groupId: group.id, requested: true });
    }
    if (!already && Number(group.created_by) !== userId) {
      await db('group_members').insert({ group_id: group.id, user_id: userId, role: 'member' });
      // Message dans le cercle : bienvenue automatique, sinon « X a rejoint le cercle »
      if (!(await require('./groupAdmin').welcome(req, group.id, userId))) try {
        const user = await db('users').where({ id: userId }).select('username').first();
        const [row] = await db('messages')
          .insert({
            group_id: group.id,
            user_id: userId,
            type: 'text',
            content: `👋 ${user?.username || 'Un membre'} a rejoint le cercle avec le lien d’invitation`,
            created_at: new Date(),
          })
          .returning(['id', 'group_id', 'user_id', 'type', 'content', 'created_at']);
        req.io?.to(`chat:group_${group.id}`).emit('chat:message', { ...row, sender_id: userId, reactions: [] });
      } catch (e) {
        console.warn('[cercle] message d’arrivée :', e.message);
      }
    }
    res.json({ ok: true, groupId: group.id, joined: !already });
  } catch (err) {
    console.error('[ERREUR] Rejoindre cercle :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Lien d'invitation (tous les membres peuvent le partager)
router.get('/:groupId/invite', async (req, res) => {
  try {
    await ensureInviteColumn();
    const userId = tokenUser(req);
    if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
    const { group, role } = await roleOf(req.params.groupId, userId);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (!role) return res.status(403).json({ error: 'Tu ne fais pas partie de ce cercle.' });
    await ensurePrivacy().catch(() => undefined);
    if (group.is_private && role !== 'admin') return res.status(403).json({ error: 'Cercle privé : seuls les admins partagent le lien.', private: true });
    res.json(await inviteFor(group));
  } catch (err) {
    console.error('[ERREUR] Lien d’invitation :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Nouveau lien (l'ancien ne marche plus) : admins seulement
router.post('/:groupId/invite/reset', async (req, res) => {
  try {
    await ensureInviteColumn();
    const userId = tokenUser(req);
    if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
    const { group, role } = await roleOf(req.params.groupId, userId);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (role !== 'admin') return res.status(403).json({ error: 'Seuls les admins peuvent changer le lien.' });
    res.json(await inviteFor({ ...group, invite_code: null }));
  } catch (err) {
    console.error('[ERREUR] Nouveau lien :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// 🔒 Demandes pour rejoindre un cercle privé : accepter ou refuser (admins)
router.post('/:groupId/requests/:userId', async (req, res) => {
  try {
    await ensurePrivacy();
    const actor = tokenUser(req);
    if (!actor) return res.status(401).json({ error: 'Reconnecte-toi.' });
    const { group, role } = await roleOf(req.params.groupId, actor);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (role !== 'admin') return res.status(403).json({ error: 'Réservé aux admins.' });
    const target = Number(req.params.userId);
    const request = await db('group_join_requests').where({ group_id: group.id, user_id: target }).first();
    if (!request) return res.status(404).json({ error: 'Demande introuvable.' });
    await db('group_join_requests').where({ id: request.id }).del();
    if (req.body?.approve) {
      await db('group_members').insert({ group_id: group.id, user_id: target, role: 'member' }).onConflict().ignore();
      require('./groupAdmin').welcome(req, group.id, target);
      await db('notifications').insert({
        user_id: target, actor_id: actor, type: 'group_join_accepted', entity_type: 'group', entity_id: group.id,
        metadata: { group_id: group.id, group_name: group.name },
      }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
    }
    // un refus se fait en silence
    res.json({ ok: true, approved: Boolean(req.body?.approve) });
  } catch (err) {
    console.error('[ERREUR] Demande cercle :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
module.exports.ensurePrivacy = ensurePrivacy;