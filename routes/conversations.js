const express = require('express');
const router = express.Router();
const db = require('../db');

// 🟢 Créer une nouvelle conversation privée entre deux utilisateurs
router.post('/create', async (req, res) => {
  let { sender_id, receiver_id } = req.body;

  // Vérification des champs
  if (!sender_id || !receiver_id) {
    return res.status(400).json({ error: "Champs manquants : sender_id ou receiver_id" });
  }

  // S'assurer que ce sont des entiers
  sender_id = parseInt(sender_id);
  receiver_id = parseInt(receiver_id);

  try {
    // Vérifie si une conversation existe déjà dans les deux sens
    const existing = await db('conversations')
      .where(function () {
        this.where('sender_id', sender_id).andWhere('receiver_id', receiver_id);
      })
      .orWhere(function () {
        this.where('sender_id', receiver_id).andWhere('receiver_id', sender_id);
      })
      .first();

    if (existing) {
      return res.json(existing);
    }

    // Crée une nouvelle conversation
    const [newConvo] = await db('conversations')
      .insert({ sender_id, receiver_id })
      .returning('*');

    res.json(newConvo);
  } catch (err) {
    console.error('[ERREUR] Création conversation :', err.message);
    res.status(500).json({ error: 'Erreur lors de la création de la conversation' });
  }
});



  



// ---------- Messages non lus (pastille « 2 » comme WhatsApp) ----------
// Pour chaque discussion, on garde l'heure de dernière lecture de l'utilisateur.
let readsReady = null;
function ensureReads() {
  if (!readsReady) {
    readsReady = db.schema
      .hasTable('chat_reads')
      .then((has) =>
        has
          ? null
          : db.schema.createTable('chat_reads', (t) => {
              t.integer('user_id').notNullable();
              t.string('chat_key', 40).notNullable();
              t.timestamp('read_at', { useTz: true }).notNullable().defaultTo(db.fn.now());
              t.primary(['user_id', 'chat_key']);
            })
      )
      .catch((error) => {
        readsReady = null;
        throw error;
      });
  }
  return readsReady;
}

// Compte les non lus de chaque discussion (les discussions jamais suivies
// commencent à zéro, pour ne pas afficher tout l'historique comme « nouveau »)
const { visibleTo } = require('./groupAdmin');
async function unreadCounts(userId, chats) {
  await ensureReads();
  const reads = await db('chat_reads').where({ user_id: userId }).select('chat_key', 'read_at');
  const readAt = new Map(reads.map((r) => [r.chat_key, r.read_at]));
  const fresh = [];
  const counts = {};
  await Promise.all(
    chats.map(async ({ key, column, id }) => {
      if (!readAt.has(key)) {
        fresh.push({ user_id: userId, chat_key: key });
        counts[key] = 0;
        return;
      }
      const row = await visibleTo(db('messages'), userId)
        .where(column, id)
        .whereNot('user_id', userId)
        .whereNull('deleted_at')
        .where('created_at', '>', readAt.get(key))
        .count({ n: '*' })
        .first();
      counts[key] = Math.min(Number(row?.n) || 0, 99);
    })
  );
  if (fresh.length) {
    await db('chat_reads').insert(fresh).onConflict(['user_id', 'chat_key']).ignore().catch(() => undefined);
  }
  return counts;
}

async function userChats(userId) {
  const privates = await db('conversations')
    .where((q) => q.where('sender_id', userId).orWhere('receiver_id', userId))
    .select('id');
  const groups = await db('groups as g')
    .where((q) =>
      q.where('g.created_by', userId).orWhereExists(function () {
        this.select(db.raw('1')).from('group_members as gm').whereRaw('gm.group_id = g.id').andWhere('gm.user_id', userId);
      })
    )
    .select('g.id');
  return [
    ...privates.map((c) => ({ key: `c${c.id}`, column: 'conversation_id', id: c.id, group: false })),
    ...groups.map((g) => ({ key: `g${g.id}`, column: 'group_id', id: g.id, group: true })),
  ];
}

// Qui a lu la discussion et jusqu'à quand (coches bleues, même sans connexion directe)
router.get('/seen/:key', async (req, res) => {
  const userId = Number(req.query.userId);
  const key = String(req.params.key || '');
  if (!userId || !/^[cg]\d+$/.test(key)) return res.status(400).json({ error: 'Données invalides.' });
  try {
    await ensureReads();
    const rows = await db('chat_reads')
      .leftJoin('users', 'users.id', 'chat_reads.user_id')
      .where('chat_reads.chat_key', key)
      .whereNot('chat_reads.user_id', userId)
      .select('chat_reads.user_id', 'chat_reads.read_at', 'users.username', 'users.profilePicture');
    res.json(rows);
  } catch (err) {
    console.error('[ERREUR] Lu par :', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Total des non lus (pastille sur « Cercles »)
router.get('/unread/:userId', async (req, res) => {
  const userId = Number(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'ID utilisateur invalide.' });
  try {
    const chats = await userChats(userId);
    const counts = await unreadCounts(userId, chats);
    let privateCount = 0;
    let groupCount = 0;
    chats.forEach((c) => {
      if (c.group) groupCount += counts[c.key] || 0;
      else privateCount += counts[c.key] || 0;
    });
    res.json({ unreadCount: privateCount + groupCount, privateCount, groupCount });
  } catch (err) {
    console.error('[ERREUR] Non lus :', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// La discussion est ouverte : tout est lu jusqu'à maintenant
router.post('/read', async (req, res) => {
  const userId = Number(req.body?.userId);
  const key = String(req.body?.key || '');
  if (!userId || !/^[cg]\d+$/.test(key)) return res.status(400).json({ error: 'Données invalides.' });
  try {
    await ensureReads();
    await db('chat_reads')
      .insert({ user_id: userId, chat_key: key, read_at: db.fn.now() })
      .onConflict(['user_id', 'chat_key'])
      .merge({ read_at: db.fn.now() });
    res.json({ ok: true });
  } catch (err) {
    console.error('[ERREUR] Lecture :', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// Récupérer les discussions privées ET les groupes de l’utilisateur.
router.get('/:userId', async (req, res) => {
  const userId = Number(req.params.userId);

  if (!Number.isSafeInteger(userId) || userId <= 0) {
    return res.status(400).json({
      error: 'ID utilisateur invalide',
    });
  }

  function messagePreview(message) {
    if (!message) return null;

    if (message.deleted_at) {
      return 'Message supprimé';
    }

    if (message.type === 'voice' || message.voice_url) {
      return '🎤 Message vocal';
    }

    if (message.type === 'call') {
      return message.content || 'Appel';
    }

    if (message.type === 'poll') {
      return `📊 ${message.content || 'Sondage'}`;
    }

    if (message.type === 'location') {
      return '📍 Position partagée';
    }

    if (message.content) {
      return message.content;
    }

    if (message.media) {
      return { image: '📷 Photo', video: '🎬 Vidéo', audio: '🎵 Audio' }[message.media_type] ||
        (message.file_name ? `📎 ${message.file_name}` : '📷 Média');
    }

    return null;
  }

  // Dernier message : envoyé par moi ? déjà lu ? appel manqué ?
  await ensureReads().catch(() => undefined);
  async function lastInfo(message, key) {
    if (!message) return {};
    const mine = Number(message.user_id) === userId;
    let read = false;
    if (mine) {
      const row = await db('chat_reads')
        .where({ chat_key: key })
        .whereNot('user_id', userId)
        .where('read_at', '>=', message.created_at)
        .first()
        .catch(() => null);
      read = Boolean(row);
    }
    let call = null;
    if (message.type === 'call') {
      let meta = message.metadata;
      if (typeof meta === 'string') {
        try {
          meta = JSON.parse(meta);
        } catch {
          meta = null;
        }
      }
      call = { status: meta?.status || 'missed', type: meta?.callType || 'audio' };
    }
    return { last_from_me: mine, last_read: read, last_call: call };
  }

  try {
    // 1. Discussions privées.
    const rawConversations = await db('conversations')
      .where(function () {
        this.where('sender_id', userId)
          .orWhere('receiver_id', userId);
      })
      .orderBy('created_at', 'desc');

    const conversations = [];

    for (const conversation of rawConversations) {
      const otherUserId =
        Number(conversation.sender_id) === userId
          ? conversation.receiver_id
          : conversation.sender_id;

      const otherUser = await db('users')
        .where({ id: otherUserId })
        .select('id', 'username', 'profilePicture')
        .first();

      const lastMessage = await db('messages')
        .where('conversation_id', conversation.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .first();

      conversations.push({
        id: conversation.id,
        is_group: false,
        is_request: Boolean(conversation.is_request),
        user_id: otherUser?.id || null,
        username: otherUser?.username || 'Compte indisponible',
        profilePicture: otherUser?.profilePicture || null,
        last_message: messagePreview(lastMessage),
        last_message_time:
          lastMessage?.created_at || conversation.created_at || null,
        ...(await lastInfo(lastMessage, `c${conversation.id}`)),
      });
    }

    // 2. Groupes dont l’utilisateur est membre.
    // Inclut également ses groupes créés, pour retrouver un groupe
    // dont l’insertion du créateur dans group_members aurait échoué.
    const groups = await db('groups as g')
      .where(function () {
        this.where('g.created_by', userId)
          .orWhereExists(function () {
            this.select(db.raw('1'))
              .from('group_members as gm')
              .whereRaw('gm.group_id = g.id')
              .andWhere('gm.user_id', userId);
          });
      })
      .select('g.*');

    for (const group of groups) {
      const lastMessage = await visibleTo(db('messages'), userId)
        .where('group_id', group.id)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .first();

      conversations.push({
        id: group.id,
        is_group: true,
        is_request: false,
        groupName: group.name || 'Groupe',
        groupPicture: group.profile_photo || null,
        description: group.description || '',
        created_by: group.created_by,
        last_message: messagePreview(lastMessage),
        last_message_time:
          lastMessage?.created_at || group.created_at || null,
        ...(await lastInfo(lastMessage, `g${group.id}`)),
      });
    }

    // Non lus par discussion
    try {
      const counts = await unreadCounts(
        userId,
        conversations.map((c) => ({ key: `${c.is_group ? 'g' : 'c'}${c.id}`, column: c.is_group ? 'group_id' : 'conversation_id', id: c.id }))
      );
      conversations.forEach((c) => {
        c.unread_count = counts[`${c.is_group ? 'g' : 'c'}${c.id}`] || 0;
        c.is_unread = c.unread_count > 0;
      });
    } catch (error) {
      console.error('[ERREUR] Non lus :', error.message);
    }

    // Les discussions ayant une activité récente apparaissent en premier.
    conversations.sort((a, b) => {
      const timeA = Date.parse(a.last_message_time) || 0;
      const timeB = Date.parse(b.last_message_time) || 0;

      return timeB - timeA;
    });

    return res.json(conversations);
  } catch (error) {
    console.error(
      '[ERREUR] Chargement des conversations et groupes :',
      error
    );

    return res.status(500).json({
      error: 'Impossible de charger les conversations et les groupes.',
    });
  }
});
                      
module.exports = router;
