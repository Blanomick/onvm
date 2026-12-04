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

module.exports = router;