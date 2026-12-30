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
const gate = require('../utils/chatGate');
async function unreadCounts(userId, chats) {
  await ensureReads();
  const known = new Set(await db('chat_reads').where({ user_id: userId }).pluck('chat_key'));
  const fresh = chats.filter((c) => !known.has(c.key));
  if (fresh.length) {
    // Discussion toute neuve où je n'ai rien écrit : son premier message compte comme non lu
    const ids = fresh.filter((c) => c.column === 'conversation_id').map((c) => c.id);
    const brandNew = ids.length
      ? await db('conversations').whereIn('id', ids).where('created_at', '>', db.raw("NOW() - INTERVAL '7 days'"))
          .whereNotExists(function () { this.select(db.raw('1')).from('messages').whereRaw('messages.conversation_id = conversations.id').where('messages.user_id', userId); })
          .select('id', 'created_at').catch(() => [])
      : [];
    const since = new Map(brandNew.map((c) => [`c${c.id}`, new Date(new Date(c.created_at).getTime() - 1000)]));
    await db('chat_reads')
      .insert(fresh.map((c) => ({ user_id: userId, chat_key: c.key, read_at: since.get(c.key) || new Date() })))
      .onConflict(['user_id', 'chat_key']).ignore().catch(() => undefined);
  }
  const counts = {};
  chats.forEach((c) => { counts[c.key] = 0; });
  // Une seule requête par type de discussion
  await Promise.all([['conversation_id', 'c'], ['group_id', 'g']].map(async ([column, letter]) => {
    const ids = chats.filter((c) => c.column === column).map((c) => c.id);
    if (!ids.length) return;
    const rows = await visibleTo(db('messages'), userId)
      .whereIn(`messages.${column}`, ids)
      .whereNot('messages.user_id', userId)
      .whereNull('messages.deleted_at')
      .whereRaw(`messages.created_at > (SELECT r.read_at FROM chat_reads r WHERE r.user_id = ? AND r.chat_key = ? || messages.${column}::text)`, [userId, letter])
      .groupBy(`messages.${column}`)
      .select(`messages.${column} as id`)
      .count({ n: '*' });
    rows.forEach((r) => { counts[`${letter}${r.id}`] = Math.min(Number(r.n) || 0, 99); });
  }));
  return counts;
}

async function userChats(userId) {
  const privates = await db('conversations')
    .where((q) => q.where('sender_id', userId).orWhere('receiver_id', userId))
    .select('id', 'sender_id', 'receiver_id');
  const groups = await db('groups as g')
    .where((q) =>
      q.where('g.created_by', userId).orWhereExists(function () {
        this.select(db.raw('1')).from('group_members as gm').whereRaw('gm.group_id = g.id').andWhere('gm.user_id', userId);
      })
    )
    .select('g.id');
  return [
    ...privates.map((c) => ({ key: `c${c.id}`, column: 'conversation_id', id: c.id, group: false, other: gate.otherOf(c, userId) })),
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
    // Demande pas encore acceptée : on ne dit pas que la personne a lu
    if (key[0] === 'c' && rows.length && (await gate.hidesReading(Number(key.slice(1)), rows[0].user_id))) return res.json([]);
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
    const view = await gate.viewOf(userId);
    // Demandes, personnes bloquées, discussions en silence ou archivées : pas dans la pastille
    const chats = (await userChats(userId)).filter((c) => {
      const p = view.prefs.get(c.key);
      return !p?.muted_at && !p?.archived_at && (c.group || (!view.request.has(c.id) && !view.blocked.has(c.other)));
    });
    const counts = await unreadCounts(userId, chats);
    let privateCount = 0;
    let groupCount = 0;
    chats.forEach((c) => {
      if (c.group) groupCount += counts[c.key] || 0;
      else privateCount += counts[c.key] || 0;
    });
    const requestCount = [...view.request.values()].filter((v) => v === 'pending').length;
    res.json({ unreadCount: privateCount + groupCount, privateCount, groupCount, requestCount });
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

/* ---------- Demandes de message ---------- */
function tokenUser(req) {
  try {
    const raw = (req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
    return Number(require('jsonwebtoken').verify(raw, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

async function requestCards(userId, onlyId = null) {
  const rows = await db('chat_requests as q')
    .join('users as u', 'u.id', 'q.from_user')
    .where({ 'q.to_user': userId, 'q.status': 'pending' })
    .whereNotIn('q.from_user', db('chat_blocks').where({ user_id: userId }).select('blocked_id'))
    .modify((q) => { if (onlyId) q.where('q.conversation_id', onlyId); })
    .orderBy('q.created_at', 'desc').limit(100)
    .select('q.conversation_id as id', 'q.created_at', 'u.id as user_id', 'u.username', 'u.profilePicture', db.raw('to_jsonb(u) ->> \'commune\' as commune'));
  if (!rows.length) return [];
  const people = rows.map((r) => r.user_id);
  const [last, mutual, posts] = await Promise.all([
    db('messages').distinctOn('conversation_id').whereIn('conversation_id', rows.map((r) => r.id)).whereNull('deleted_at')
      .orderBy([{ column: 'conversation_id' }, { column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }]),
    // les gens que je suis et qui suivent cette personne
    db('follows as a').join('follows as b', 'b.followerId', 'a.followingId').join('users', 'users.id', 'b.followerId')
      .where('a.followerId', userId).whereIn('b.followingId', people)
      .select('b.followingId as person', 'users.username').limit(2000),
    db('publications').whereIn('userId', people).groupBy('userId').select('userId').count({ n: '*' }).catch(() => []),
  ]);
  const lastBy = new Map(last.map((m) => [m.conversation_id, m]));
  const postBy = new Map(posts.map((p) => [Number(p.userId), Number(p.n)]));
  return rows.map((r) => {
    const friends = mutual.filter((m) => Number(m.person) === Number(r.user_id)).map((m) => m.username);
    return {
      ...r,
      message: messagePreview(lastBy.get(r.id)),
      message_at: lastBy.get(r.id)?.created_at || r.created_at,
      mutual: friends.length,
      mutual_names: friends.slice(0, 3),
      posts: postBy.get(Number(r.user_id)) || 0,
    };
  });
}

router.get('/requests', async (req, res) => {
  const me = tokenUser(req);
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await gate.ensure();
    res.json(await requestCards(me, Number(req.query.id) || null));
  } catch (err) {
    console.error('[ERREUR] Demandes :', err.message);
    res.status(500).json({ error: 'Erreur serveur.' });
  }
});

// accept | refuse | block | unblock
router.post('/:id/answer', async (req, res) => {
  const me = tokenUser(req);
  const id = Number(req.params.id);
  const action = String(req.body?.action || '');
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  if (!id || !['accept', 'refuse', 'block', 'unblock'].includes(action)) return res.status(400).json({ error: 'Action inconnue.' });
  try {
    await gate.ensure();
    const convo = await db('conversations').where({ id }).first();
    if (!convo || ![Number(convo.sender_id), Number(convo.receiver_id)].includes(me)) return res.status(404).json({ error: 'Discussion introuvable.' });
    const other = gate.otherOf(convo, me);
    if (action === 'accept') await gate.accept(id, me);
    if (action === 'refuse') {
      await db('chat_requests').where({ conversation_id: id, to_user: me, status: 'pending' }).update({ status: 'refused', decided_at: db.fn.now() });
    }
    if (action === 'block') {
      await db('chat_blocks').insert({ user_id: me, blocked_id: other }).onConflict(['user_id', 'blocked_id']).ignore();
      await db('chat_requests').where({ conversation_id: id, to_user: me, status: 'pending' }).update({ status: 'refused', decided_at: db.fn.now() });
    }
    if (action === 'unblock') await db('chat_blocks').where({ user_id: me, blocked_id: other }).del();
    res.json({ ok: true });
  } catch (err) {
    console.error('[ERREUR] Réponse à une demande :', err.message);
    res.status(500).json({ error: 'Action impossible.' });
  }
});

/* ---------- Épingler, couper le son, archiver ---------- */
router.put('/prefs/:key', async (req, res) => {
  const me = tokenUser(req);
  const key = String(req.params.key || '');
  if (!me) return res.status(401).json({ error: 'Reconnecte-toi.' });
  if (!/^[cg]\d+$/.test(key)) return res.status(400).json({ error: 'Discussion inconnue.' });
  const patch = {};
  ['pinned', 'muted', 'archived'].forEach((name) => {
    if (typeof req.body?.[name] === 'boolean') patch[`${name}_at`] = req.body[name] ? new Date() : null;
  });
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Rien à changer.' });
  if (patch.archived_at) patch.pinned_at = null;
  try {
    await gate.ensure();
    if (patch.pinned_at) {
      const n = await db('chat_prefs').where({ user_id: me }).whereNotNull('pinned_at').whereNot('chat_key', key).count({ n: '*' }).first();
      if (Number(n?.n) >= 5) return res.status(409).json({ error: 'Déjà 5 discussions épinglées : enlève-en une d’abord.' });
    }
    await db('chat_prefs').insert({ user_id: me, chat_key: key, ...patch }).onConflict(['user_id', 'chat_key']).merge(patch);
    res.json({ ok: true });
  } catch (err) {
    console.error('[ERREUR] Réglage discussion :', err.message);
    res.status(500).json({ error: 'Action impossible.' });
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

  try {
    await ensureReads().catch(() => undefined);
    const view = await gate.viewOf(userId);
    const [rawConversations, groups] = await Promise.all([
      db('conversations').where((q) => q.where('sender_id', userId).orWhere('receiver_id', userId)),
      // Groupes dont je suis membre, et ceux que j'ai créés
      db('groups as g').where((q) => q.where('g.created_by', userId).orWhereExists(function () {
        this.select(db.raw('1')).from('group_members as gm').whereRaw('gm.group_id = g.id').andWhere('gm.user_id', userId);
      })).select('g.*'),
    ]);
    const convIds = rawConversations.map((c) => c.id);
    const groupIds = groups.map((g) => g.id);
    const people = [...new Set(rawConversations.map((c) => gate.otherOf(c, userId)).filter(Boolean))];
    const newest = (column) => [{ column }, { column: 'created_at', order: 'desc' }, { column: 'id', order: 'desc' }];
    const [users, lastPrivate, lastGroup, reads, stories] = await Promise.all([
      people.length ? db('users').whereIn('id', people).select('id', 'username', 'profilePicture', db.raw("to_jsonb(users) ->> 'last_seen_at' as last_seen_at")) : [],
      convIds.length ? db('messages').distinctOn('conversation_id').whereIn('conversation_id', convIds).orderBy(newest('conversation_id')) : [],
      groupIds.length ? visibleTo(db('messages'), userId).distinctOn('group_id').whereIn('group_id', groupIds).orderBy(newest('group_id')) : [],
      db('chat_reads').whereIn('chat_key', [...convIds.map((id) => `c${id}`), ...groupIds.map((id) => `g${id}`)]).whereNot('user_id', userId)
        .groupBy('chat_key').select('chat_key').max({ at: 'read_at' }).catch(() => []),
      people.length
        ? db('stories').whereIn('userId', people).where('created_at', '>', db.raw("NOW() - INTERVAL '24 hours'"))
            .whereRaw("COALESCE(to_jsonb(stories) ->> 'audience', 'followers') = 'followers'").distinct('userId').pluck('userId').catch(() => [])
        : [],
    ]);
    const userBy = new Map(users.map((u) => [Number(u.id), u]));
    const lastBy = new Map([...lastPrivate.map((m) => [`c${m.conversation_id}`, m]), ...lastGroup.map((m) => [`g${m.group_id}`, m])]);
    const readBy = new Map(reads.map((r) => [r.chat_key, new Date(r.at).getTime()]));
    const withStory = new Set(stories.map(Number));
    // demandes que J'AI envoyées et qui attendent : ne pas afficher « lu »
    const waiting = new Set((await db('chat_requests').where({ from_user: userId }).whereNot('status', 'accepted').pluck('conversation_id')).map(Number));

    const common = (key) => {
      const message = lastBy.get(key);
      const pref = view.prefs.get(key);
      const out = {
        last_message: messagePreview(message),
        pinned: Boolean(pref?.pinned_at),
        pinned_at: pref?.pinned_at || null,
        muted: Boolean(pref?.muted_at),
        archived: Boolean(pref?.archived_at),
      };
      if (!message) return out;
      let meta = message.metadata;
      if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
      out.last_from_me = Number(message.user_id) === userId;
      out.last_read = out.last_from_me && !(key[0] === 'c' && waiting.has(Number(key.slice(1))))
        && (readBy.get(key) || 0) >= new Date(message.created_at).getTime();
      out.last_call = message.type === 'call' ? { status: meta?.status || 'missed', type: meta?.callType || 'audio' } : null;
      // réaction ou réponse à une story : la phrase dépend de qui l'a envoyée
      out.last_story = meta?.kind === 'story' && !message.deleted_at
        ? { action: meta.action, emoji: meta.emoji || null, count: Array.isArray(meta.points) ? meta.points.length : 1 } : null;
      return out;
    };

    const conversations = [];
    for (const conversation of rawConversations) {
      const id = Number(conversation.id);
      const other = gate.otherOf(conversation, userId);
      const state = view.request.get(id);
      const last = lastBy.get(`c${id}`);
      if (state === 'refused' || view.blocked.has(other)) continue;
      // quelqu'un a ouvert la discussion sans rien écrire : rien à montrer
      if (!last && Number(conversation.sender_id) !== userId) continue;
      const user = userBy.get(other);
      const seen = user?.last_seen_at ? new Date(user.last_seen_at).getTime() : 0;
      conversations.push({
        id,
        is_group: false,
        is_request: state === 'pending',
        user_id: user?.id || null,
        username: user?.username || 'Compte indisponible',
        profilePicture: user?.profilePicture || null,
        online: Date.now() - seen < 60 * 1000,
        has_story: withStory.has(other),
        last_message_time: last?.created_at || conversation.created_at || null,
        ...common(`c${id}`),
      });
    }
    for (const group of groups) {
      conversations.push({
        id: group.id,
        is_group: true,
        is_request: false,
        groupName: group.name || 'Groupe',
        groupPicture: group.profile_photo || null,
        description: group.description || '',
        created_by: group.created_by,
        last_message_time: lastBy.get(`g${group.id}`)?.created_at || group.created_at || null,
        ...common(`g${group.id}`),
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
