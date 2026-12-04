   // backend/routes/messages.js
const express = require('express');
const router = express.Router();
const db = require('../db');
const multer = require('multer');
const path = require('path');
const fs = require('fs');

// 📁 dossier uploads
const uploadsDir = path.join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

// 🎛️ stockage pour message media (images/vidéos/audio)
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '');
    cb(null, `message_${Date.now()}${ext}`);
  },
});
const upload = multer({ storage, limits: { fileSize: 200 * 1024 * 1024 } });

/**
 * POST /api/messages/send
 * Accepte FormData:
 *  - conversation_id (number, required)
 *  - sender_id OU user_id (number, required)
 *  - content (string, optionnel)
 *  - media (file, optionnel)
 *
 * Renvoie le message inséré et émet en temps réel via socket.io :
 *   io.to(`chat:${conversation_id}`).emit("chat:message", message)
 */
// ---- Nouveau handler réutilisable + 2 routes (send et racine) ----
// ---- Nouveau handler réutilisable + 2 routes (send et racine) ----

/* ------------------------------------------------------------------ */
/* Messagerie avancée : réponses, réactions, modifier, supprimer,      */
/* épingler, transférer                                                */
/* ------------------------------------------------------------------ */
const EDIT_WINDOW_MS = 15 * 60 * 1000;
const ALLOWED_REACTIONS = ['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥', '👏'];

let extrasReady = null;
function ensureMessageExtras() {
  if (!extrasReady) {
    extrasReady = (async () => {
      const columns = [
        ['reply_to_id', (t) => t.integer('reply_to_id').nullable()],
        ['edited_at', (t) => t.timestamp('edited_at').nullable()],
        ['deleted_at', (t) => t.timestamp('deleted_at').nullable()],
        ['pinned_at', (t) => t.timestamp('pinned_at').nullable()],
        ['pinned_by', (t) => t.integer('pinned_by').nullable()],
        ['forwarded', (t) => t.boolean('forwarded').notNullable().defaultTo(false)],
      ];
      for (const [name, add] of columns) {
        if (!(await db.schema.hasColumn('messages', name))) {
          await db.schema.alterTable('messages', add);
        }
      }
      if (!(await db.schema.hasTable('message_reactions'))) {
        await db.schema.createTable('message_reactions', (t) => {
          t.increments('id').primary();
          t.integer('message_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.string('emoji', 16).notNullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
          t.unique(['message_id', 'user_id']);
        });
      }
    })().catch((error) => {
      extrasReady = null;
      throw error;
    });
  }
  return extrasReady;
}
ensureMessageExtras().catch((e) => console.warn('[MESSAGES] Colonnes :', e.message));

const MESSAGE_FIELDS = [
  'messages.id',
  'messages.conversation_id',
  'messages.group_id',
  'messages.user_id as sender_id',
  'messages.type',
  'messages.content',
  'messages.media',
  'messages.voice_url',
  'messages.duration',
  'messages.created_at',
  'messages.reply_to_id',
  'messages.edited_at',
  'messages.deleted_at',
  'messages.pinned_at',
  'messages.forwarded',
];

// Ajoute la citation, les réactions et masque les messages supprimés
async function enrichMessages(messages) {
  if (!messages.length) return messages;
  const ids = messages.map((m) => m.id);
  const replyIds = [...new Set(messages.map((m) => m.reply_to_id).filter(Boolean))];

  const [reactions, replies] = await Promise.all([
    db('message_reactions').select('message_id', 'user_id', 'emoji').whereIn('message_id', ids),
    replyIds.length
      ? db('messages')
          .leftJoin('users', 'users.id', 'messages.user_id')
          .select('messages.id', 'messages.user_id', 'messages.type', 'messages.content', 'messages.media', 'messages.deleted_at', 'users.username')
          .whereIn('messages.id', replyIds)
      : [],
  ]);

  const byMessage = new Map();
  for (const r of reactions) {
    const list = byMessage.get(r.message_id) || [];
    list.push({ userId: r.user_id, emoji: r.emoji });
    byMessage.set(r.message_id, list);
  }
  const replyMap = new Map(replies.map((r) => [r.id, r]));

  return messages.map((m) => {
    const deleted = Boolean(m.deleted_at);
    const reply = m.reply_to_id ? replyMap.get(m.reply_to_id) : null;
    return {
      ...m,
      content: deleted ? null : m.content,
      media: deleted ? null : m.media,
      voice_url: deleted ? null : m.voice_url,
      deleted,
      edited: Boolean(m.edited_at) && !deleted,
      pinned: Boolean(m.pinned_at) && !deleted,
      reactions: byMessage.get(m.id) || [],
      reply_to: reply
        ? {
            id: reply.id,
            sender_id: reply.user_id,
            username: reply.username,
            type: reply.type,
            text: reply.deleted_at
              ? 'Message supprimé'
              : reply.type === 'voice'
              ? 'Message vocal'
              : (reply.content || (reply.media ? 'Photo ou vidéo' : '')).slice(0, 140),
          }
        : null,
    };
  });
}

async function loadMessage(id) {
  const message = await db('messages').select(MESSAGE_FIELDS).where('messages.id', id).first();
  if (!message) return null;
  const [enriched] = await enrichMessages([message]);
  return enriched;
}

// Le membre a-t-il accès à la discussion de ce message ?
async function canAccess(message, userId) {
  if (!message || !userId) return false;
  if (message.conversation_id) {
    const convo = await db('conversations').where({ id: message.conversation_id }).first();
    return Boolean(convo) && [Number(convo.sender_id), Number(convo.receiver_id)].includes(Number(userId));
  }
  if (message.group_id) {
    const member = await db('group_members').where({ group_id: message.group_id, user_id: userId }).first();
    if (member) return true;
    const group = await db('groups').where({ id: message.group_id }).first().catch(() => null);
    return Number(group?.created_by || group?.creator_id || group?.owner_id) === Number(userId);
  }
  return false;
}

function roomOf(message) {
  return `chat:${message.group_id ? `group_${message.group_id}` : String(message.conversation_id)}`;
}

function emitUpdate(req, message) {
  try {
    req.io?.to(roomOf(message)).emit('chat:update', message);
  } catch (error) {
    console.warn('[socket] Mise à jour message :', error.message);
  }
}

function actorId(req) {
  return Number(req.body?.user_id || req.body?.userId || req.query?.userId) || null;
}

async function handleSendMessage(req, res) {
  try {
   const { conversation_id, group_id } = req.body;
const user_id = Number(req.body.user_id || req.body.sender_id);

const conversationId = conversation_id ? Number(conversation_id) : null;
const groupId = group_id ? Number(group_id) : null;
    // 🔧 NOUVEAU : on gère type/voice_url/duration
    const type = (req.body.type || 'text').toLowerCase(); // 'text' | 'voice'
    const voice_url = (req.body.voice_url || '').trim();  // URL Cloudinary MP3 OU /media/xxx (fallback)
    const duration = req.body.duration ? Number(req.body.duration) : null;

    const content = (req.body.content || '').trim();
    const replyToId = Number(req.body.reply_to_id) || null;
    await ensureMessageExtras().catch(() => undefined);
    // on garde le support fichier pour "media" (images/vidéos) si présent
    const mediaPath = req.file ? `/uploads/${req.file.filename}` : null;

   if ((!conversationId && !groupId) || !user_id) {
  return res.status(400).json({
    error: 'conversation_id ou group_id, et user_id/sender_id requis',
  });
}

if (conversationId && groupId) {
  return res.status(400).json({
    error: 'Impossible d’envoyer avec conversation_id et group_id en même temps',
  });
}

    // 🔧 VALIDATION selon le type
    if (type === 'text') {
      if (!content && !mediaPath) {
        return res.status(400).json({ error: 'Message texte vide : content ou media requis.' });
      }
    } else if (type === 'voice') {
      if (!voice_url) {
        return res.status(400).json({ error: 'voice_url requis pour un message vocal.' });
      }
    } else {
      return res.status(400).json({ error: "type invalide (attendu: 'text' ou 'voice')." });
    }

    // 🔧 INSERT avec nouvelles colonnes
   const [message] = await db('messages')
  .insert({
    conversation_id: conversationId,
    group_id: groupId,
    user_id,
    type,
    content: type === 'text' ? content : null,
    media: type === 'text' ? mediaPath : null,
    voice_url: type === 'voice' ? voice_url : null,
    duration: type === 'voice' ? duration : null,
    created_at: new Date(),
    ...(replyToId ? { reply_to_id: replyToId } : {}),
  })
      .returning([
  'id',
  'conversation_id',
  'group_id',
  'user_id',
  'type',
  'content',
  'media',
  'voice_url',
  'duration',
  'created_at',
]);

    // notif destinataire (idempotent)
    try {
      const convo = conversationId
  ? await db('conversations').where({ id: conversationId }).first()
  : null;
      if (convo) {
        const toUserId = (user_id === convo.sender_id) ? convo.receiver_id : convo.sender_id;
        if (toUserId && toUserId !== user_id) {
          // 🔧 snippet adapté (texte, média ou vocal)
          const snippetBase =
            type === 'voice' ? '[vocal]'
            : (content || (mediaPath ? '[media]' : ''));

          await db('notifications')
            .insert({
              user_id: toUserId,
              actor_id: user_id,
              type: 'message',
              entity_type: 'message',
              entity_id: message.id,
              metadata: {
  snippet: (snippetBase || "").slice(0, 120),
  conversation_id: conversationId,
},
            })
            .onConflict(['type','user_id','actor_id','entity_type','entity_id'])
            .ignore();
        }
      }
    } catch (e) {
      console.warn('[notifications] message non critique:', e.message);
    }

    // Diffusion dans la discussion privée ou le groupe concerné.
try {
  const chatId = groupId
    ? `group_${groupId}`
    : String(conversationId);

  const full = (await loadMessage(message.id).catch(() => null)) || message;
  req.io?.to(`chat:${chatId}`).emit('chat:message', {
    ...full,
    group_id: groupId,
    conversation_id: conversationId,
    sender_id: user_id,
  });
} catch (error) {
  console.warn('[socket] Diffusion message :', error.message);
}

    return res.status(201).json(message);
  } catch (err) {
    console.error('[ERREUR] Envoi message :', err);
    return res.status(500).json({ error: "Erreur lors de l'enregistrement du message" });
  }
}


// ➜ expose les deux chemins, ancien et nouveau
router.post('/send', upload.single('media'), handleSendMessage);  // POST /api/messages/send
router.post('/',     upload.single('media'), handleSendMessage);  // POST /api/messages






/* ---------- Réagir (même emoji = retirer) ---------- */
router.post('/:id/react', async (req, res) => {
  const userId = actorId(req);
  const emoji = String(req.body?.emoji || '');
  if (!ALLOWED_REACTIONS.includes(emoji)) return res.status(400).json({ error: 'Réaction invalide.' });
  try {
    await ensureMessageExtras();
    const raw = await db('messages').where({ id: req.params.id }).first();
    if (!(await canAccess(raw, userId))) return res.status(403).json({ error: 'Accès refusé.' });
    if (raw.deleted_at) return res.status(409).json({ error: 'Message supprimé.' });
    const existing = await db('message_reactions').where({ message_id: raw.id, user_id: userId }).first();
    if (existing?.emoji === emoji) await db('message_reactions').where({ id: existing.id }).del();
    else if (existing) await db('message_reactions').where({ id: existing.id }).update({ emoji });
    else await db('message_reactions').insert({ message_id: raw.id, user_id: userId, emoji });
    const message = await loadMessage(raw.id);
    emitUpdate(req, message);
    res.json(message);
  } catch (error) {
    console.error('[MESSAGES] Réaction :', error.message);
    res.status(500).json({ error: 'Réaction impossible.' });
  }
});

/* ---------- Modifier (auteur, 15 minutes) ---------- */
router.put('/:id', async (req, res) => {
  const userId = actorId(req);
  const content = String(req.body?.content || '').trim();
  if (!content) return res.status(400).json({ error: 'Le message ne peut pas être vide.' });
  try {
    await ensureMessageExtras();
    const raw = await db('messages').where({ id: req.params.id }).first();
    if (!raw || Number(raw.user_id) !== Number(userId)) return res.status(403).json({ error: 'Tu ne peux modifier que tes messages.' });
    if (raw.deleted_at) return res.status(409).json({ error: 'Message supprimé.' });
    if ((raw.type || 'text') !== 'text') return res.status(400).json({ error: 'Seuls les textes se modifient.' });
    if (Date.now() - new Date(raw.created_at).getTime() > EDIT_WINDOW_MS) {
      return res.status(409).json({ error: 'Plus de 15 minutes : ce message ne peut plus être modifié.' });
    }
    await db('messages').where({ id: raw.id }).update({ content: content.slice(0, 4000), edited_at: new Date() });
    const message = await loadMessage(raw.id);
    emitUpdate(req, message);
    res.json(message);
  } catch (error) {
    console.error('[MESSAGES] Modifier :', error.message);
    res.status(500).json({ error: 'Modification impossible.' });
  }
});

/* ---------- Supprimer pour tout le monde (auteur) ---------- */
router.delete('/:id', async (req, res) => {
  const userId = actorId(req);
  try {
    await ensureMessageExtras();
    const raw = await db('messages').where({ id: req.params.id }).first();
    if (!raw || Number(raw.user_id) !== Number(userId)) return res.status(403).json({ error: 'Tu ne peux supprimer que tes messages.' });
    await db('messages').where({ id: raw.id }).update({ deleted_at: new Date(), pinned_at: null });
    await db('message_reactions').where({ message_id: raw.id }).del();
    const message = await loadMessage(raw.id);
    emitUpdate(req, message);
    res.json(message);
  } catch (error) {
    console.error('[MESSAGES] Supprimer :', error.message);
    res.status(500).json({ error: 'Suppression impossible.' });
  }
});

/* ---------- Épingler / désépingler ---------- */
router.post('/:id/pin', async (req, res) => {
  const userId = actorId(req);
  try {
    await ensureMessageExtras();
    const raw = await db('messages').where({ id: req.params.id }).first();
    if (!(await canAccess(raw, userId))) return res.status(403).json({ error: 'Accès refusé.' });
    if (raw.deleted_at) return res.status(409).json({ error: 'Message supprimé.' });
    await db('messages')
      .where({ id: raw.id })
      .update(raw.pinned_at ? { pinned_at: null, pinned_by: null } : { pinned_at: new Date(), pinned_by: userId });
    const message = await loadMessage(raw.id);
    emitUpdate(req, message);
    res.json(message);
  } catch (error) {
    console.error('[MESSAGES] Épingler :', error.message);
    res.status(500).json({ error: 'Action impossible.' });
  }
});

/* ---------- Transférer vers une autre discussion ou un cercle ---------- */
router.post('/:id/forward', async (req, res) => {
  const userId = actorId(req);
  const conversationId = Number(req.body?.conversation_id) || null;
  const groupId = Number(req.body?.group_id) || null;
  if ((!conversationId && !groupId) || (conversationId && groupId)) {
    return res.status(400).json({ error: 'Choisis une discussion.' });
  }
  try {
    await ensureMessageExtras();
    const raw = await db('messages').where({ id: req.params.id }).first();
    if (!(await canAccess(raw, userId))) return res.status(403).json({ error: 'Accès refusé.' });
    if (raw.deleted_at) return res.status(409).json({ error: 'Message supprimé.' });
    const target = { conversation_id: conversationId, group_id: groupId };
    if (!(await canAccess(target, userId))) return res.status(403).json({ error: 'Tu n’es pas dans cette discussion.' });

    const [copy] = await db('messages')
      .insert({
        conversation_id: conversationId,
        group_id: groupId,
        user_id: userId,
        type: raw.type || 'text',
        content: raw.content,
        media: raw.media,
        voice_url: raw.voice_url,
        duration: raw.duration,
        forwarded: true,
        created_at: new Date(),
      })
      .returning(['id']);
    const message = await loadMessage(copy.id ?? copy);
    try {
      req.io?.to(roomOf(message)).emit('chat:message', message);
    } catch (error) {
      console.warn('[socket] Transfert :', error.message);
    }
    res.status(201).json(message);
  } catch (error) {
    console.error('[MESSAGES] Transférer :', error.message);
    res.status(500).json({ error: 'Transfert impossible.' });
  }
});

router.get('/group/:groupId', async (req, res) => {
  const { groupId } = req.params;

  try {
    const group = await db('groups').where({ id: groupId }).first();

    if (!group) {
      return res.status(404).json({ error: 'Groupe introuvable' });
    }

    await ensureMessageExtras().catch(() => undefined);
    const messages = await enrichMessages(
      await db('messages')
        .where({ group_id: groupId })
        .orderBy('created_at', 'asc')
        .select(MESSAGE_FIELDS)
    );

    return res.json({
      group,
      messages,
    });
  } catch (err) {
    console.error('[ERREUR] Récupération messages groupe :', err);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

/**
 * GET /api/messages/:conversationId
 * ⚠️ Renvoie un **tableau** de messages (compat avec ton Chat.js actuel)
 * Si tu veux aussi renvoyer l’autre utilisateur, utilise ?withUser=1
 */
router.get('/:conversationId', async (req, res) => {
  const { conversationId } = req.params;
  const withUser = String(req.query.withUser || '') === '1';

  try {
    const convo = await db('conversations').where('id', conversationId).first();
    if (!convo) {
      return res.status(404).json({ error: 'Conversation introuvable' });
    }

    await ensureMessageExtras().catch(() => undefined);
    const messages = await enrichMessages(
      await db('messages')
        .where('conversation_id', conversationId)
        .orderBy('created_at', 'asc')
        .select(MESSAGE_FIELDS)
    );

    if (!withUser) {
      // 🔁 FRONT COMPAT: renvoie uniquement le tableau
      return res.json(messages);
    }

    // Optionnel: renvoyer aussi le profil de l'autre participant si demandé
    const { viewerId } = req.query;
    const vId = viewerId ? Number(viewerId) : null;
    const otherUserId = vId != null ? (vId === convo.sender_id ? convo.receiver_id : convo.sender_id)
                                    : (convo.sender_id ?? convo.receiver_id);
    const other = otherUserId ? await db('users').where('id', otherUserId).first() : null;

    return res.json({
      messages,
      user: other ? {
        id: other.id,
        username: other.username,
        profilePicture: other.profilePicture,
      } : null,
    });
  } catch (err) {
    console.error('[ERREUR] Récupération des messages :', err);
    return res.status(500).json({ error: 'Erreur serveur' });
  }
});

module.exports = router;
