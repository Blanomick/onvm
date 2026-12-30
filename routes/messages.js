   // backend/routes/messages.js
const express = require('express');
const router = express.Router();
const db = require('../db');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const chatGate = require('../utils/chatGate');

const cloudinary = require('cloudinary').v2;
if (process.env.CLOUDINARY_CLOUD_NAME) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET,
  });
}
let push = null;
try { push = require('../push'); } catch { push = null; }

// Les fichiers ne sont plus gardés sur le disque du serveur (Render les efface
// à chaque redémarrage) : ils partent sur Cloudinary.
const storage = multer.memoryStorage();
const upload = multer({ storage, limits: { fileSize: 100 * 1024 * 1024 } });

function uploadBuffer(file) {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { resource_type: 'auto', folder: 'onvm_messages', use_filename: true, unique_filename: true },
      (error, result) => (error ? reject(error) : resolve(result))
    );
    stream.end(file.buffer);
  });
}

function mediaKind(mime = '', name = '') {
  const value = `${mime} ${name}`.toLowerCase();
  if (/image\//.test(value) || /\.(jpe?g|png|gif|webp|heic|avif)\b/.test(value)) return 'image';
  if (/video\//.test(value) || /\.(mp4|mov|webm|mkv|3gp)\b/.test(value)) return 'video';
  if (/audio\//.test(value) || /\.(mp3|m4a|ogg|wav|aac|opus)\b/.test(value)) return 'audio';
  return 'file';
}

function safeMediaUrl(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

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
        ['media_type', (t) => t.string('media_type', 16).nullable()],
        ['file_name', (t) => t.string('file_name', 255).nullable()],
        ['file_size', (t) => t.bigInteger('file_size').nullable()],
        ['metadata', (t) => t.jsonb('metadata').nullable()],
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
      if (!(await db.schema.hasTable('message_poll_votes'))) {
        await db.schema.createTable('message_poll_votes', (t) => {
          t.increments('id').primary();
          t.integer('message_id').notNullable().index();
          t.integer('user_id').notNullable();
          t.integer('option_index').notNullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
          t.unique(['message_id', 'user_id', 'option_index']);
        });
      }
      // Les nouveaux types (sondage, position) ne doivent pas être bloqués
      await db.raw('ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_type_check').catch(() => undefined);
      if (!(await db.schema.hasColumn('groups', 'profile_photo'))) {
        await db.schema.alterTable('groups', (t) => t.text('profile_photo').nullable());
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
  'messages.media_type',
  'messages.file_name',
  'messages.file_size',
  'messages.metadata',
];

// Ajoute la citation, les réactions et masque les messages supprimés
async function enrichMessages(messages) {
  if (!messages.length) return messages;
  const ids = messages.map((m) => m.id);
  const replyIds = [...new Set(messages.map((m) => m.reply_to_id).filter(Boolean))];

  const pollIds = messages.filter((m) => m.type === 'poll').map((m) => m.id);
  const votes = pollIds.length
    ? await db('message_poll_votes').select('message_id', 'user_id', 'option_index').whereIn('message_id', pollIds).catch(() => [])
    : [];
  const votesByMessage = new Map();
  for (const v of votes) {
    const list = votesByMessage.get(v.message_id) || [];
    list.push({ userId: v.user_id, option: v.option_index });
    votesByMessage.set(v.message_id, list);
  }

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
      metadata: deleted ? (m.metadata?.deleted_by_admin ? { deleted_by_admin: true } : null) : m.metadata,
      deleted_by_admin: deleted && Boolean(m.metadata?.deleted_by_admin),
      votes: m.type === 'poll' ? votesByMessage.get(m.id) || [] : undefined,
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
              : reply.type === 'poll'
              ? `Sondage : ${reply.content || ''}`
              : reply.type === 'location'
              ? 'Position partagée'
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
  // Le jeton fait foi quand il est là (impossible de se faire passer pour quelqu'un d'autre)
  try {
    const raw = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
    const id = raw ? Number(require('jsonwebtoken').verify(raw, process.env.JWT_SECRET)?.id) : null;
    if (id) return id;
  } catch { /* jeton invalide : ancienne appli */ }
  return Number(req.body?.user_id || req.body?.userId || req.query?.userId) || null;
}

// Prévient les membres d'un cercle (notification même appli fermée)
async function notifyGroup(groupId, senderId, message, mentioned = []) {
  if (!push?.sendToUser) return;
  try {
    await chatGate.ensure().catch(() => undefined);
    const muted = new Set((await db('chat_prefs').where({ chat_key: `g${groupId}` }).whereNotNull('muted_at').pluck('user_id').catch(() => [])).map(Number));
    const [group, sender, members] = await Promise.all([
      db('groups').where({ id: groupId }).first(),
      db('users').where({ id: senderId }).select('username', 'profilePicture').first(),
      db('group_members').where({ group_id: groupId }).select('user_id'),
    ]);
    const body = `${sender?.username || 'Quelqu’un'} : ${previewText(message)}`.slice(0, 160);
    for (const { user_id: memberId } of members) {
      if (Number(memberId) === Number(senderId)) continue;
      const tagged = mentioned.includes(Number(memberId));
      if (muted.has(Number(memberId)) && !tagged) continue; // cercle en silence
      push.sendToUser(memberId, {
        type: 'message',
        title: tagged
          ? `${sender?.username || 'Quelqu’un'} t’a mentionné dans ${group?.name || 'le groupe'}`
          : group?.name || 'Cercle',
        body: tagged ? previewText(message).slice(0, 160) : body,
        url: `/chat/group/${groupId}`,
        tag: `chat-group-${groupId}`,
        icon: /^https:/.test(sender?.profilePicture || '') ? sender.profilePicture : undefined,
      }).catch(() => undefined);
    }
  } catch (error) {
    console.warn('[notifications] cercle :', error.message);
  }
}

function previewText(m) {
  if (!m) return 'Nouveau message';
  if (m.type === 'voice') return '🎤 Message vocal';
  if (m.type === 'poll') return `📊 Sondage : ${m.content || ''}`;
  if (m.type === 'location') return '📍 Position partagée';
  if (m.content) return m.content;
  const many = Number(m.metadata?.album?.i) === 0 ? Number(m.metadata.album.n) || 1 : 1;
  if (many > 1) return `📷 ${many} photos et vidéos`;
  if (m.media_type === 'image') return '📷 Photo';
  if (m.media_type === 'video') return '🎬 Vidéo';
  if (m.media_type === 'audio') return '🎵 Audio';
  if (m.media) return `📎 ${m.file_name || 'Fichier'}`;
  return 'Nouveau message';
}

// Une photo transférée ne fait plus partie de son album
function forwardedMetadata(value) {
  const meta = parseJson(value);
  if (!meta) return null;
  const { album, ...rest } = meta;
  return Object.keys(rest).length ? JSON.stringify(rest) : null;
}

function storyMetadata(value) {
  const raw = parseJson(value);
  if (!raw || raw.kind !== 'story') return null;
  const storyId = Number(raw.storyId);
  if (!storyId) return null;
  const num = (v) => (Number.isFinite(Number(v)) ? Math.min(100, Math.max(0, Number(v))) : null);
  const media = /^https:\/\/res\.cloudinary\.com\//.test(String(raw.media || '')) ? String(raw.media).slice(0, 600) : null;
  return {
    kind: 'story',
    action: ['reaction', 'reply', 'voice'].includes(raw.action) ? raw.action : 'reaction',
    storyId,
    emoji: raw.emoji ? String(raw.emoji).slice(0, 16) : null,
    x: num(raw.x),
    y: num(raw.y),
    media,
    mediaType: ['image', 'video', 'text', 'audio'].includes(raw.mediaType) ? raw.mediaType : null,
    background: raw.background ? String(raw.background).slice(0, 40) : null,
    text: raw.text ? String(raw.text).slice(0, 140) : null,
    storyAt: raw.storyAt ? String(raw.storyAt).slice(0, 40) : null,
    owner: raw.owner ? String(raw.owner).slice(0, 60) : null,
    // Plusieurs cœurs tapotés d'un coup : leurs positions
    points: Array.isArray(raw.points)
      ? raw.points.slice(0, 20).map((p) => ({ x: num(p?.x), y: num(p?.y) })).filter((p) => p.x != null && p.y != null)
      : undefined,
  };
}

// Mentions dans un groupe : @pseudo ou @tous
async function groupMentions(groupId, senderId, content) {
  if (!groupId || !content || !content.includes('@')) return null;
  const members = await db('group_members')
    .join('users', 'group_members.user_id', 'users.id')
    .where('group_members.group_id', groupId)
    .select('users.id', 'users.username');
  const lower = content.toLowerCase();
  const all = /(^|\s)@(tous|everyone|all)\b/i.test(content);
  const ids = members
    .filter((m) => Number(m.id) !== Number(senderId))
    .filter((m) => all || (m.username && new RegExp(`(^|[^\\w])@${m.username.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w])`).test(lower)))
    .map((m) => Number(m.id));
  return ids.length || all ? { all, ids } : null;
}

function parseJson(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function handleSendMessage(req, res) {
  try {
    const conversationId = req.body.conversation_id ? Number(req.body.conversation_id) : null;
    const groupId = req.body.group_id ? Number(req.body.group_id) : null;
    const user_id = actorId(req) || Number(req.body.sender_id) || null;

    const type = String(req.body.type || 'text').toLowerCase();
    const voice_url = safeMediaUrl(req.body.voice_url);
    const duration = req.body.duration ? Number(req.body.duration) : null;
    const content = String(req.body.content || '').trim().slice(0, 16000);
    const replyToId = Number(req.body.reply_to_id) || null;
    await ensureMessageExtras().catch(() => undefined);

    if ((!conversationId && !groupId) || !user_id) {
      return res.status(400).json({ error: 'conversation_id ou group_id, et user_id/sender_id requis' });
    }
    if (conversationId && groupId) {
      return res.status(400).json({ error: 'Choisis une seule discussion.' });
    }
    if (!(await canAccess({ conversation_id: conversationId, group_id: groupId }, user_id))) {
      return res.status(403).json({ error: 'Tu ne fais pas partie de cette discussion.' });
    }
    // 👑 Cercle : sourdine, mode annonce, règles à accepter
    if (groupId) {
      const p = await require('./groupAdmin').perm(groupId, user_id).catch(() => null);
      if (p && !p.canPost) {
        if (p.mutedUntil) return res.status(403).json({ error: 'Tu es en sourdine dans ce cercle.', muted_until: p.mutedUntil });
        if (p.needsRules) return res.status(403).json({ error: 'Accepte d’abord les règles du cercle.', needs_rules: true });
        if (p.announce) return res.status(403).json({ error: 'Seuls les admins peuvent écrire dans ce cercle.', announce: true });
      }
    }

    // Pièce jointe : envoyée directement sur Cloudinary par l'appli (media_url)
    // ou reçue ici (ancien mode) puis envoyée sur Cloudinary.
    let media = safeMediaUrl(req.body.media_url);
    let media_type = media ? mediaKind(req.body.media_type, req.body.file_name || media) : null;
    let file_name = req.body.file_name ? String(req.body.file_name).slice(0, 255) : null;
    let file_size = Number(req.body.file_size) || null;
    if (req.body.media_type && ['image', 'video', 'audio', 'file'].includes(req.body.media_type)) {
      media_type = media ? req.body.media_type : null;
    }

    if (!media && req.file) {
      try {
        const result = await uploadBuffer(req.file);
        media = result.secure_url;
        media_type = mediaKind(req.file.mimetype, req.file.originalname);
        file_name = String(req.file.originalname || '').slice(0, 255) || null;
        file_size = req.file.size || null;
      } catch (error) {
        console.error('[MESSAGES] Cloudinary :', error.message);
        return res.status(503).json({ error: 'Le fichier n’a pas pu être envoyé. Réessaie.' });
      }
    }

    let metadata = null;
    if (type === 'text') {
      if (!content && !media) {
        return res.status(400).json({ error: 'Message vide.' });
      }
      // Réaction ou réponse à une story : carte avec la miniature
      const storyMeta = storyMetadata(req.body.metadata);
      if (storyMeta) metadata = storyMeta;
      // Sticker ou GIF : affiché en grand, sans bulle
      const extra = parseJson(req.body.metadata) || {};
      if (!storyMeta && media && ['sticker', 'gif'].includes(extra.kind)) {
        metadata = { kind: extra.kind };
        media_type = 'image';
      }
      // Photos envoyées ensemble : { album: { id, i, n } }
      const album = extra.album;
      if (!metadata && media && ['image', 'video'].includes(media_type) && /^[\w-]{6,40}$/.test(String(album?.id || ''))) {
        metadata = { album: { id: String(album.id), i: Math.max(0, Number(album.i) || 0), n: Math.min(30, Math.max(1, Number(album.n) || 1)) } };
      }
    } else if (type === 'voice') {
      if (!voice_url) return res.status(400).json({ error: 'voice_url requis pour un message vocal.' });
    } else if (type === 'poll') {
      const raw = parseJson(req.body.metadata) || {};
      const options = (Array.isArray(raw.options) ? raw.options : [])
        .map((o) => String(o || '').trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 10);
      if (!content || options.length < 2) {
        return res.status(400).json({ error: 'Un sondage a besoin d’une question et de 2 choix minimum.' });
      }
      metadata = { options, multiple: Boolean(raw.multiple) };
    } else if (type === 'location') {
      const raw = parseJson(req.body.metadata) || {};
      const lat = Number(raw.lat);
      const lng = Number(raw.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return res.status(400).json({ error: 'Position invalide.' });
      }
      metadata = { lat, lng, accuracy: Number(raw.accuracy) || null };
    } else {
      return res.status(400).json({ error: 'Type de message inconnu.' });
    }

    // Première fois qu'on écrit à quelqu'un qui ne nous suit pas : c'est une demande
    const gate = conversationId ? await chatGate.beforeMessage(conversationId, user_id) : null;
    if (gate?.error) return res.status(403).json({ error: gate.error });

    const mentions = type === 'text' ? await groupMentions(groupId, user_id, content).catch(() => null) : null;
    if (mentions) metadata = { ...(metadata || {}), mentions: mentions.ids, mentionAll: mentions.all };

    const [inserted] = await db('messages')
      .insert({
        conversation_id: conversationId,
        group_id: groupId,
        user_id,
        type,
        content: ['text', 'poll', 'location'].includes(type) ? content || null : null,
        media: type === 'text' ? media : null,
        media_type: type === 'text' ? media_type : null,
        file_name: type === 'text' ? file_name : null,
        file_size: type === 'text' ? file_size : null,
        voice_url: type === 'voice' ? voice_url : null,
        duration: type === 'voice' ? duration : null,
        metadata: metadata ? JSON.stringify(metadata) : null,
        created_at: new Date(),
        ...(replyToId ? { reply_to_id: replyToId } : {}),
      })
      .returning(['id']);

    const message = await loadMessage(inserted.id ?? inserted);

    // Notification : discussion privée (via la table) ou cercle (push direct)
    // Album : une seule notification, pour la première photo
    const quiet = Number(metadata?.album?.i) > 0;
    try {
      if (quiet) {
        // rien : la première photo a déjà prévenu
      } else if (conversationId) {
        const toUserId = gate?.quiet ? null : gate?.to;
        if (toUserId && Number(toUserId) !== Number(user_id)) {
          const snippet = type === 'voice' ? '[vocal]' : previewText(message);
          await db('notifications')
            .insert({
              user_id: toUserId,
              actor_id: user_id,
              type: 'message',
              entity_type: 'message',
              entity_id: message.id,
              metadata: { snippet: String(snippet).slice(0, 120), conversation_id: conversationId, ...(gate?.request ? { request: true } : {}) },
            })
            .onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id'])
            .ignore();
        }
      } else {
        notifyGroup(groupId, user_id, message, mentions?.ids || []);
      }
    } catch (e) {
      console.warn('[notifications] message non critique:', e.message);
    }

    try {
      req.io?.to(roomOf(message)).emit('chat:message', { ...message, sender_id: user_id });
      chatGate.nudge(req.io, { conversationId, groupId });
    } catch (error) {
      console.warn('[socket] Diffusion message :', error.message);
    }

    return res.status(201).json(message);
  } catch (err) {
    console.error('[ERREUR] Envoi message :', err);
    return res.status(500).json({ error: "Erreur lors de l'enregistrement du message" });
  }
}

/* ---------- Ouvrir un document (PDF, ZIP…) ----------
   Cloudinary bloque l'affichage direct des PDF et ZIP sur les comptes
   gratuits (erreur 401). On passe par un lien de téléchargement signé. */
// Téléchargement : on renvoie le fichier nous-mêmes avec son vrai nom
// (« Content-Disposition: attachment ») pour qu'il s'enregistre sur le téléphone.
async function streamDownload(res, source, name) {
  const upstream = await fetch(source);
  if (!upstream.ok || !upstream.body) {
    return res.status(upstream.status === 404 ? 404 : 502).send('Fichier introuvable.');
  }
  const safe = String(name || 'document').replace(/[\r\n"\\/]/g, '_').slice(0, 150) || 'document';
  const ascii = safe.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7E]/g, '_');
  res.set('Content-Type', upstream.headers.get('content-type') || 'application/octet-stream');
  const len = upstream.headers.get('content-length');
  if (len) res.set('Content-Length', len);
  res.set('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
  res.set('Cache-Control', 'private, max-age=3600');
  const { Readable } = require('stream');
  Readable.fromWeb(upstream.body).on('error', () => res.end()).pipe(res);
  return undefined;
}

router.get('/file', async (req, res) => {
  try {
    const url = new URL(String(req.query.u || ''));
    const download = req.query.dl === '1';
    const name = String(req.query.name || '') || decodeURIComponent(url.pathname.split('/').pop() || 'document');
    // Photo ou vidéo signée ONVM (logo incrusté) : le fichier est déjà prêt
    if (download && url.hostname === 'res.cloudinary.com' && /\/l_(video:)?onvm_(brand|sign):/.test(url.pathname)) {
      return await streamDownload(res, url.toString(), name);
    }
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    const match = url.hostname === 'res.cloudinary.com'
      ? url.pathname.match(new RegExp(`^/${cloud}/(raw|image|video)/upload/(?:v\\d+/)?(.+)$`))
      : null;
    if (!match || !process.env.CLOUDINARY_API_SECRET) {
      if (download && url.hostname === 'res.cloudinary.com') return await streamDownload(res, url.toString(), name);
      return res.redirect(302, url.toString());
    }
    const resourceType = match[1];
    let publicId = decodeURIComponent(match[2]);
    let format = '';
    if (resourceType === 'image' || resourceType === 'video') {
      const dot = publicId.lastIndexOf('.');
      if (dot > 0) {
        format = publicId.slice(dot + 1);
        publicId = publicId.slice(0, dot);
      }
    }
    const signed = cloudinary.utils.private_download_url(publicId, format, {
      resource_type: resourceType,
      type: 'upload',
      expires_at: Math.round(Date.now() / 1000) + 3600,
      attachment: download,
    });
    if (download) {
      // Lien signé d'abord ; s'il est refusé (fichier public), on prend le lien direct
      const probe = await fetch(signed, { method: 'HEAD' }).catch(() => null);
      return await streamDownload(res, probe && probe.ok ? signed : url.toString(), name);
    }
    res.set('Cache-Control', 'no-store');
    return res.redirect(302, signed);
  } catch {
    if (!res.headersSent) return res.status(400).send('Lien de fichier invalide.');
    return undefined;
  }
});

/* ---------- Signature pour envoyer un fichier directement sur Cloudinary ---------- */
router.get('/upload-signature', (req, res) => {
  if (!process.env.CLOUDINARY_API_SECRET) {
    return res.status(503).json({ error: 'Stockage des fichiers non configuré.' });
  }
  const params = { folder: 'onvm_messages', timestamp: Math.round(Date.now() / 1000) };
  const signature = cloudinary.utils.api_sign_request(params, process.env.CLOUDINARY_API_SECRET);
  res.json({
    cloudName: process.env.CLOUDINARY_CLOUD_NAME,
    apiKey: process.env.CLOUDINARY_API_KEY,
    ...params,
    signature,
  });
});

/* ---------- Médias, fichiers et liens d'une discussion ---------- */
router.get('/library', async (req, res) => {
  const userId = actorId(req);
  const conversationId = Number(req.query.conversation_id) || null;
  const groupId = Number(req.query.group_id) || null;
  try {
    await ensureMessageExtras();
    if (!(await canAccess({ conversation_id: conversationId, group_id: groupId }, userId))) {
      return res.status(403).json({ error: 'Accès refusé.' });
    }
    const rows = await require('./groupAdmin').visibleTo(db('messages'), userId)
      .select(MESSAGE_FIELDS)
      .where(conversationId ? { conversation_id: conversationId } : { group_id: groupId })
      .whereNull('deleted_at')
      .andWhere(function () {
        this.whereNotNull('media')
          .orWhereNotNull('voice_url')
          .orWhere('content', 'ilike', '%http%')
          .orWhere('type', 'location');
      })
      .orderBy('created_at', 'desc')
      .limit(300);
    res.json(rows);
  } catch (error) {
    console.error('[MESSAGES] Médiathèque :', error.message);
    res.status(500).json({ error: 'Chargement impossible.' });
  }
});

/* ---------- Voter dans un sondage ---------- */
router.post('/:id/vote', async (req, res) => {
  const userId = actorId(req);
  const option = Number(req.body?.option);
  try {
    await ensureMessageExtras();
    const raw = await db('messages').where({ id: req.params.id }).first();
    if (!raw || raw.type !== 'poll') return res.status(404).json({ error: 'Sondage introuvable.' });
    if (!(await canAccess(raw, userId))) return res.status(403).json({ error: 'Accès refusé.' });
    const meta = parseJson(raw.metadata) || {};
    if (!Number.isInteger(option) || option < 0 || option >= (meta.options || []).length) {
      return res.status(400).json({ error: 'Choix invalide.' });
    }
    const mine = await db('message_poll_votes').where({ message_id: raw.id, user_id: userId });
    if (mine.some((v) => v.option_index === option)) {
      await db('message_poll_votes').where({ message_id: raw.id, user_id: userId, option_index: option }).del();
    } else {
      if (!meta.multiple) await db('message_poll_votes').where({ message_id: raw.id, user_id: userId }).del();
      await db('message_poll_votes').insert({ message_id: raw.id, user_id: userId, option_index: option });
    }
    const message = await loadMessage(raw.id);
    emitUpdate(req, message);
    res.json(message);
  } catch (error) {
    console.error('[MESSAGES] Vote :', error.message);
    res.status(500).json({ error: 'Vote impossible.' });
  }
});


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
    await db('messages').where({ id: raw.id }).update({ content: content.slice(0, 16000), edited_at: new Date() });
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
    if (!raw) return res.status(404).json({ error: 'Message introuvable.' });
    const own = Number(raw.user_id) === Number(userId);
    let byStaff = false;
    if (!own && raw.group_id) {
      const ga = require('./groupAdmin');
      const p = await ga.perm(raw.group_id, userId).catch(() => ({}));
      const author = await ga.perm(raw.group_id, raw.user_id).catch(() => ({}));
      // un modérateur ne supprime pas les messages des admins
      byStaff = ga.isStaff(p.role) && !(p.role === 'mod' && author.role === 'admin');
    }
    if (!own && !byStaff) return res.status(403).json({ error: 'Tu ne peux supprimer que tes messages.' });
    await db('messages').where({ id: raw.id }).update({
      deleted_at: new Date(), pinned_at: null,
      ...(byStaff ? { metadata: JSON.stringify({ deleted_by_admin: true }) } : {}),
    });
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
    if (raw.group_id) {
      const ga = require('./groupAdmin');
      const p = await ga.perm(raw.group_id, userId).catch(() => ({}));
      if (!ga.isStaff(p.role)) return res.status(403).json({ error: 'Seuls les admins et modérateurs épinglent.' });
      if (!raw.pinned_at) {
        const count = await db('messages').where({ group_id: raw.group_id }).whereNotNull('pinned_at').whereNull('deleted_at').count('* as n').first();
        if (Number(count?.n) >= 3) return res.status(409).json({ error: 'Déjà 3 messages épinglés : désépingle-en un d’abord.' });
      }
    }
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

    const gate = conversationId ? await chatGate.beforeMessage(conversationId, userId) : null;
    if (gate?.error) return res.status(403).json({ error: gate.error });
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
        media_type: raw.media_type,
        file_name: raw.file_name,
        file_size: raw.file_size,
        metadata: forwardedMetadata(raw.metadata),
        forwarded: true,
        created_at: new Date(),
      })
      .returning(['id']);
    const message = await loadMessage(copy.id ?? copy);
    try {
      req.io?.to(roomOf(message)).emit('chat:message', message);
      chatGate.nudge(req.io, { conversationId, groupId });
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

    // Retiré du cercle = le cercle n'existe plus pour lui (pas même les anciens messages)
    let viewerId = null;
    try {
      const raw = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
      viewerId = Number(require('jsonwebtoken').verify(raw, process.env.JWT_SECRET)?.id) || null;
    } catch { viewerId = null; }
    if (!viewerId) return res.status(401).json({ error: 'Reconnecte-toi.' });
    if (!(await canAccess({ group_id: Number(groupId) }, viewerId))) {
      return res.status(404).json({ error: 'Groupe introuvable', gone: true });
    }

    await ensureMessageExtras().catch(() => undefined);
    const messages = await enrichMessages(
      await require('./groupAdmin').visibleTo(db('messages').where({ group_id: groupId }), viewerId)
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

    // Demande en attente ou personne bloquée : la discussion affiche le bon panneau
    let request = null;
    if (vId && other && Number(other.id) !== vId) {
      const view = await chatGate.viewOf(vId).catch(() => null);
      if (view?.blocked.has(Number(other.id))) request = { state: 'blocked' };
      else if (view?.request.get(Number(convo.id)) === 'pending') request = { state: 'pending' };
    }

    return res.json({
      messages,
      request,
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
