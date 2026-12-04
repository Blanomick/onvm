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

// 🔥 AJOUT MEMBRE
router.post('/:groupId/add-member', async (req, res) => {
  try {
    const { groupId } = req.params;
    const { user_id } = req.body;

    if (!user_id) {
      return res.status(400).json({ error: 'user_id requis' });
    }

    await db('group_members').insert({
      group_id: groupId,
      user_id,
      role: 'member',
    });

    res.json({ success: true });

  } catch (err) {
    console.error('[ERREUR] Ajout membre :', err);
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
    const userId = tokenUser(req) || Number(req.query.userId) || null;
    const { group, role } = await roleOf(req.params.groupId, userId);
    if (!group) return res.status(404).json({ error: 'Cercle introuvable' });
    if (!role) return res.status(403).json({ error: 'Tu ne fais pas partie de ce cercle.' });
    const members = await db('group_members')
      .join('users', 'group_members.user_id', 'users.id')
      .where('group_members.group_id', group.id)
      .select('users.id', 'users.username', 'users.profilePicture', 'group_members.role');
    res.json({
      id: group.id,
      name: group.name,
      description: group.description || '',
      profile_photo: group.profile_photo || null,
      created_by: group.created_by,
      created_at: group.created_at,
      myRole: role,
      members: members.map((m) => ({ ...m, role: Number(m.id) === Number(group.created_by) ? 'admin' : m.role || 'member' })),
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
    await db('group_members').where({ group_id: group.id, user_id: target }).del();
    res.json({ ok: true });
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
      members: members.slice(0, 6),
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
    if (!already && Number(group.created_by) !== userId) {
      await db('group_members').insert({ group_id: group.id, user_id: userId, role: 'member' });
      // Message dans le cercle : « X a rejoint le cercle »
      try {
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

module.exports = router;