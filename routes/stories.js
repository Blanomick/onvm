const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('path');
const db = require('../db');





const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const storage = multer.memoryStorage();
const uploadStory = multer({ storage }).fields([
  { name: 'media', maxCount: 1 },
  { name: 'background', maxCount: 1 },
]);




const jwt = require('jsonwebtoken');

function viewerOf(req) {
  const token = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (token) {
    try {
      return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null;
    } catch {
      // ignore
    }
  }
  return Number(req.query.viewer || req.query.userId) || null;
}

// Colonnes des nouvelles stories (texte posé, stickers, musique, audience)
let extrasReady = null;
function ensureStoryExtras() {
  if (!extrasReady) {
    extrasReady = (async () => {
      for (const [column, add] of [
        ['background', (t) => t.string('background', 40).nullable()],
        ['font', (t) => t.string('font', 20).nullable()],
        ['overlays', (t) => t.jsonb('overlays').nullable()],
        ['music', (t) => t.jsonb('music').nullable()],
        ['audience', (t) => t.string('audience', 12).notNullable().defaultTo('followers')],
        ['circle_id', (t) => t.integer('circle_id').nullable()],
        // Story partagée depuis un groupe : « publié par ablygroupe & Yvan »
        ['source_group_id', (t) => t.integer('source_group_id').nullable()],
        ['source_group_name', (t) => t.string('source_group_name', 120).nullable()],
        ['source_group_photo', (t) => t.text('source_group_photo').nullable()],
        // Cadrage de la photo/vidéo : 'fit' (entière, fond flou) ou 'fill' (plein écran)
        ['media_fit', (t) => t.string('media_fit', 8).nullable()],
      ]) {
        if (!(await db.schema.hasColumn('stories', column))) await db.schema.alterTable('stories', add);
      }
      if (!(await db.schema.hasTable('close_friends'))) {
        await db.schema.createTable('close_friends', (t) => {
          t.integer('user_id').notNullable();
          t.integer('friend_id').notNullable();
          t.primary(['user_id', 'friend_id']);
        });
      }
    })().catch((error) => {
      extrasReady = null;
      throw error;
    });
  }
  return extrasReady;
}

function cleanJson(value, max = 20000) {
  if (value == null || value === '') return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    const text = JSON.stringify(parsed);
    return text.length > max ? null : text;
  } catch {
    return null;
  }
}

// Qui peut voir quoi : abonnés (tout le monde), cercle proche, ou un cercle
async function visibleTo(viewer, stories) {
  const needsClose = stories.some((s) => s.audience === 'close');
  const needsCircle = stories.some((s) => s.audience === 'circle');
  const close = needsClose && viewer
    ? new Set((await db('close_friends').where({ friend_id: viewer }).pluck('user_id')).map(Number))
    : new Set();
  const circles = needsCircle && viewer
    ? new Set((await db('group_members').where({ user_id: viewer }).pluck('group_id')).map(Number))
    : new Set();
  return stories.filter((s) => {
    if (s.audience === 'archived') return false;
    if (Number(s.userId) === Number(viewer)) return true;
    if (!s.audience || s.audience === 'followers') return true;
    if (s.audience === 'close') return close.has(Number(s.userId));
    if (s.audience === 'circle') return circles.has(Number(s.circle_id));
    return false;
  });
}

// Mon cercle proche + mes cercles (pour choisir qui voit la story)
router.get('/audiences', async (req, res) => {
  const me = viewerOf(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensureStoryExtras();
    const [close, people, circles] = await Promise.all([
      db('close_friends').where({ user_id: me }).pluck('friend_id'),
      db('users')
        .select('users.id', 'users.username', 'users.profilePicture')
        .whereIn('users.id', function () {
          this.select('followerId').from('follows').where({ followingId: me })
            .union(function () {
              this.select('followingId').from('follows').where({ followerId: me });
            });
        })
        .orderBy('users.username')
        .limit(500),
      db('groups')
        .select('groups.id', 'groups.name')
        .whereIn('groups.id', db('group_members').select('group_id').where({ user_id: me }))
        .orWhere('groups.created_by', me)
        .orderBy('groups.name'),
    ]);
    res.json({ closeFriends: close.map(Number), people, circles });
  } catch (err) {
    console.error('[STORIES] audiences :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.put('/close-friends', async (req, res) => {
  const me = viewerOf(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((id) => id && id !== me))].slice(0, 500);
  try {
    await ensureStoryExtras();
    await db.transaction(async (trx) => {
      await trx('close_friends').where({ user_id: me }).del();
      if (ids.length) await trx('close_friends').insert(ids.map((friend_id) => ({ user_id: me, friend_id })));
    });
    res.json({ closeFriends: ids });
  } catch (err) {
    console.error('[STORIES] cercle proche :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

router.delete('/:storyId', async (req, res) => {
  const me = viewerOf(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    const story = await db('stories').where({ id: req.params.storyId }).first();
    if (!story) return res.status(404).json({ error: 'Story introuvable.' });
    if (Number(story.userId) !== me) return res.status(403).json({ error: 'Ce n’est pas ta story.' });
    await db('story_views').where({ story_id: story.id }).del().catch(() => undefined);
    await db('story_comments').where({ story_id: story.id }).del().catch(() => undefined);
    await db('story_likes').where({ storyId: story.id }).del().catch(() => undefined);
    // Une story gardée « À la une » reste sur le profil : on la retire seulement des 24 h
    const kept = await db('story_highlight_items').where({ story_id: story.id }).first().catch(() => null);
    if (kept && req.query.everywhere !== '1') {
      await db('stories').where({ id: story.id }).update({ audience: 'archived' });
      return res.json({ ok: true, archived: true });
    }
    await db('story_highlight_items').where({ story_id: story.id }).del().catch(() => undefined);
    await db('stories').where({ id: story.id }).del();
    res.json({ ok: true });
  } catch (err) {
    console.error('[STORIES] suppression :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// ✅ GET toutes les stories avec URL formatée
router.get('/', async (req, res) => {
  try {
    await ensureStoryExtras().catch(() => undefined);
    // Une story vit 24 h
    const all = await db('stories')
      .select('stories.*', 'users.username', 'users.profilePicture')
      .leftJoin('users', 'stories.userId', 'users.id')
      .where('stories.created_at', '>', new Date(Date.now() - 24 * 60 * 60 * 1000))
      .orderBy('stories.created_at', 'desc');
    const stories = await visibleTo(viewerOf(req), all);

 const formattedStories = stories.map(story => ({
   ...story,
  media: story.media
    ? (story.media.startsWith('http') ? story.media : `${process.env.BASE_URL}/uploads/${story.media}`)
    : null,
   profilePicture: story.profilePicture
     ? (story.profilePicture.startsWith('http') ? story.profilePicture : `${process.env.BASE_URL}/uploads/${story.profilePicture}`)
     : null,
}));



    res.json(formattedStories);
  } catch (err) {
    console.error('Erreur lors de la récupération des stories :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});





// ✅ POST une nouvelle story
// Carte d'une story citée dans une discussion : encore visible ? gardée « À la une » ?
router.get('/:storyId/card', async (req, res) => {
  const id = Number(req.params.storyId);
  if (!id) return res.status(400).json({ error: 'Story invalide.' });
  try {
    await ensureStoryExtras().catch(() => undefined);
    const story = await db('stories')
      .leftJoin('users', 'stories.userId', 'users.id')
      .select('stories.*', 'users.username', 'users.profilePicture')
      .where('stories.id', id)
      .first();
    if (!story) return res.json({ exists: false });
    let highlighted = false;
    try {
      if (await db.schema.hasTable('story_highlight_items')) {
        highlighted = Boolean(await db('story_highlight_items').where({ story_id: id }).first());
      }
    } catch {
      highlighted = false;
    }
    const expired = Date.now() - new Date(story.created_at).getTime() > 24 * 60 * 60 * 1000;
    const visible = !expired || highlighted;
    res.json({ exists: true, expired, highlighted, story: visible ? story : null });
  } catch (error) {
    console.error('[STORIES] Carte :', error.message);
    res.status(500).json({ error: 'Story indisponible.' });
  }
});

router.post('/', uploadStory, async (req, res) => {
  console.log('[STORIES POST] content-type=', req.headers['content-type']);
  console.log('[STORIES POST] body keys=', Object.keys(req.body));
  console.log('[STORIES POST] has files=', !!req.files);

  const { userId, type, text } = req.body;
  let mediaUrl = /^https:\/\/res\.cloudinary\.com\//.test(String(req.body.mediaUrl || '')) ? req.body.mediaUrl : null;
  await ensureStoryExtras().catch(() => undefined);

if (!userId || !type) {
  const manquants = [];
  if (!userId) manquants.push('userId');
  if (!type) manquants.push('type');
  return res.status(400).json({ error: `Champs manquants: ${manquants.join(', ')}` });
}

  try {
    // 🖼️ Si un média est présent (image / vidéo / fond)
  if (req.files && req.files.media && req.files.media[0]) {
  await new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        resource_type: 'auto',
        folder: 'onvm_stories',
        quality: 'auto:best',
      },
      (error, result) => {
        if (error) {
          console.error('[CLOUDINARY] Erreur upload :', error);
          return reject(error);
        }
        mediaUrl = result.secure_url;
        resolve();
      }
    );

    stream.end(req.files.media[0].buffer);
  });
}


 // 📥 Préparation des données à insérer (compatibles avec le schéma actuel)
const insertData = {
  userId,
  type,
  media: mediaUrl,
  text: text ? String(text).slice(0, 1000) : null,
  created_at: new Date(),
};
if (req.body.background) insertData.background = String(req.body.background).slice(0, 40);
if (req.body.font) insertData.font = String(req.body.font).slice(0, 20);
const overlays = cleanJson(req.body.overlays);
if (overlays) insertData.overlays = overlays;
const music = cleanJson(req.body.music, 4000);
if (music) insertData.music = music;
if (['followers', 'close', 'circle'].includes(req.body.audience)) insertData.audience = req.body.audience;
if (['fit', 'fill'].includes(req.body.mediaFit)) insertData.media_fit = req.body.mediaFit;
const sourceGroupId = Number(req.body.sourceGroupId) || null;
if (sourceGroupId) {
  const member = await db('group_members').where({ group_id: sourceGroupId, user_id: Number(userId) }).first();
  if (!member) return res.status(403).json({ error: 'Tu ne fais pas partie de ce groupe.' });
  const group = await db('groups').where({ id: sourceGroupId }).first();
  if (group?.is_private) {
    return res.status(403).json({ error: 'Cercle privé : son contenu ne peut pas être partagé en story.' });
  }
  if (!group) return res.status(404).json({ error: 'Groupe introuvable.' });
  insertData.source_group_id = sourceGroupId;
  insertData.source_group_name = String(group.name || 'Groupe').slice(0, 120);
  insertData.source_group_photo = group.profile_photo || null;
}
if (insertData.audience === 'circle') insertData.circle_id = Number(req.body.circleId) || null;
if (!['image', 'video', 'text', 'audio'].includes(type)) return res.status(400).json({ error: 'Type de story invalide.' });
if (type !== 'text' && !mediaUrl) return res.status(400).json({ error: 'Photo ou vidéo manquante.' });

// ⚠️ Si ta BDD a vraiment ces colonnes, décommente prudemment.
// if (typeof backgroundColor === 'string') insertData.backgroundColor = backgroundColor;
// if (tagsValue != null) insertData.tags = tagsValue;


    const [newStory] = await db('stories').insert(insertData).returning('*');

    // 💜 Alerte douce aux abonnés (pas pour une story de cercle)
    if (newStory && insertData.audience !== 'circle' && !insertData.source_group_id) {
      (async () => {
        const plus = require('./notifPlus');
        let only = null;
        if (insertData.audience === 'close') {
          only = await db('close_friends').where({ user_id: Number(userId) }).pluck('friend_id').catch(() => []);
        }
        await plus.notifyFollowers(Number(userId), 'friend_story', 'story', newStory.id, only);
      })().catch(() => undefined);
    }

    res.status(201).json(newStory);
  } catch (err) {
    console.error('Erreur lors de la création de la story :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});



router.post('/:storyId/comments', async (req, res) => {
  const { storyId } = req.params;
  const { userId, comment } = req.body;

  if (!userId || !comment) {
    return res.status(400).json({ error: 'Champs manquants' });
  }

  try {
    // 🔹 Récupère les infos de la story commentée
    const story = await db('stories').where({ id: storyId }).first();

    if (!story) {
      return res.status(404).json({ error: 'Story introuvable' });
    }

    // 🔹 Enregistre le commentaire
    const [newComment] = await db('story_comments')
      .insert({
        story_id: storyId,
        user_id: userId,
        comment,
        created_at: new Date()
      })
      .returning('*');

    // 🔹 Formatte le média de la story pour l’affichage
// 🔔 Notification (commentaire de story) pour le propriétaire
const ownerId = story.userId;
if (ownerId && ownerId !== Number(userId)) {
  await db('notifications')
    .insert({
      user_id: ownerId,
      actor_id: Number(userId),
      type: 'comment_story',
      entity_type: 'story',
      entity_id: Number(storyId),
      metadata: { snippet: (comment || '').slice(0, 120) },
    })
    .onConflict(['type','user_id','actor_id','entity_type','entity_id'])
    .ignore();
}

// 🔹 Formatte le média de la story pour l’affichage
const storyMediaUrl = story.media
  ? (story.media.startsWith('http')
      ? story.media
      : `${process.env.BASE_URL}/uploads/${story.media}`)
  : null;

res.status(201).json({
  ...newComment,
  storyMedia: storyMediaUrl,
  storyType: story.type,
  storyCreatedAt: story.created_at
});


  } catch (err) {
    console.error('Erreur ajout commentaire :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});


// ✅ Récupérer les commentaires d'une story
router.get('/:storyId/comments', async (req, res) => {
  const { storyId } = req.params;

  try {
    const comments = await db('story_comments')
      .select('story_comments.*', 'users.username', 'users.profilePicture')
      .leftJoin('users', 'story_comments.user_id', 'users.id')
      .where({ story_id: storyId })
      .orderBy('story_comments.created_at', 'asc');

    res.json(comments);
  } catch (err) {
    console.error('Erreur récupération commentaires :', err.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});




// Table des vues (créée au besoin)
let viewsReady = null;
function ensureViewsTable() {
  if (!viewsReady) {
    viewsReady = (async () => {
      if (!(await db.schema.hasTable('story_views'))) {
        await db.schema.createTable('story_views', (table) => {
          table.increments('id').primary();
          table.integer('story_id').notNullable().index();
          table.integer('user_id').notNullable();
          table.timestamp('created_at').defaultTo(db.fn.now());
          table.unique(['story_id', 'user_id']);
        });
      }
    })().catch((error) => {
      viewsReady = null;
      throw error;
    });
  }
  return viewsReady;
}

// Enregistre « X a vu ta story » (une seule fois par personne)
router.post('/:storyId/view', async (req, res) => {
  const storyId = Number(req.params.storyId);
  const userId = Number(req.body?.userId);
  if (!storyId || !userId) return res.status(400).json({ error: 'Données manquantes' });
  try {
    await ensureViewsTable();
    const story = await db('stories').select('userId').where({ id: storyId }).first();
    if (!story) return res.status(404).json({ error: 'Story introuvable' });
    if (Number(story.userId) !== userId) {
      const exists = await db('story_views').where({ story_id: storyId, user_id: userId }).first();
      if (!exists) await db('story_views').insert({ story_id: storyId, user_id: userId });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('[STORIES] Vue :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Qui a vu la story (du plus récent au plus ancien)
router.get('/:storyId/views', async (req, res) => {
  try {
    await ensureViewsTable();
    const views = await db('story_views')
      .leftJoin('users', 'story_views.user_id', 'users.id')
      .where({ story_id: req.params.storyId })
      .select('users.id', 'users.username', 'users.profilePicture', 'story_views.created_at')
      .orderBy('story_views.created_at', 'desc');
    res.json(views);
  } catch (error) {
    console.error('[STORIES] Vues :', error.message);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});

// Pour les likes d’une story
router.get('/:storyId/likes', async (req, res) => {
  try {
    const likes = await db('story_likes')
      .leftJoin('users', 'story_likes.userId', 'users.id')
      .where({ storyId: req.params.storyId })
      .select('users.id', 'users.username', 'users.profilePicture')
      .orderBy('story_likes.created_at', 'desc');

    res.json(likes);
  } catch (e) {
    console.error('[ERREUR] get story likes:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});





// ✅ Like d'une story + notification au propriétaire
router.post('/:storyId/like', async (req, res) => {
  const { storyId } = req.params;
  const { userId } = req.body;

  if (!userId) return res.status(400).json({ error: 'userId requis' });

  try {
    // Vérifie que la story existe
    const story = await db('stories').where({ id: storyId }).first();
    if (!story) return res.status(404).json({ error: 'Story introuvable' });

    // Évite les doublons (unique(userId, storyId))
    const exists = await db('story_likes').where({ userId, storyId }).first();
    if (exists) {
      return res.status(400).json({ error: 'Déjà likée' });
    }

    await db('story_likes').insert({ userId, storyId });

    // 🔔 Notification pour le propriétaire
    const ownerId = story.userId;
    if (ownerId && ownerId !== Number(userId)) {
      await db('notifications')
        .insert({
          user_id: ownerId,                 // destinataire
          actor_id: Number(userId),         // auteur de l’action
          type: 'like_story',
          entity_type: 'story',
          entity_id: Number(storyId),
          metadata: {},
        })
        .onConflict(['type','user_id','actor_id','entity_type','entity_id'])
        .ignore(); // pas de doublon
    }

    res.json({ ok: true });
  } catch (e) {
    console.error('[ERREUR] like story:', e);
    res.status(500).json({ error: 'Erreur serveur' });
  }
});




module.exports = router;
