// 🚪 Qui peut écrire à qui : demandes de message, blocages, et réglages d'une
// discussion (épinglée, en silence, archivée).
//
// Une « demande » naît quand quelqu'un écrit pour la première fois à une
// personne qui ne le suit pas. Les discussions déjà commencées ne changent pas.
const db = require('../db');

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await db.raw(`CREATE TABLE IF NOT EXISTS chat_requests (
        conversation_id INTEGER PRIMARY KEY,
        from_user INTEGER NOT NULL,
        to_user INTEGER NOT NULL,
        status VARCHAR(12) NOT NULL DEFAULT 'pending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        decided_at TIMESTAMPTZ
      )`);
      await db.raw('CREATE INDEX IF NOT EXISTS chat_requests_to_idx ON chat_requests (to_user, status)');
      await db.raw(`CREATE TABLE IF NOT EXISTS chat_blocks (
        user_id INTEGER NOT NULL,
        blocked_id INTEGER NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, blocked_id)
      )`);
      await db.raw(`CREATE TABLE IF NOT EXISTS chat_prefs (
        user_id INTEGER NOT NULL,
        chat_key VARCHAR(40) NOT NULL,
        pinned_at TIMESTAMPTZ,
        muted_at TIMESTAMPTZ,
        archived_at TIMESTAMPTZ,
        PRIMARY KEY (user_id, chat_key)
      )`);
    })().catch((error) => { ready = null; throw error; });
  }
  return ready;
}
ensure().catch((e) => console.warn('[DISCUSSIONS] Tables :', e.message));

const otherOf = (convo, userId) => Number(Number(convo.sender_id) === Number(userId) ? convo.receiver_id : convo.sender_id);
const isBlocked = async (by, who) => Boolean(await db('chat_blocks').where({ user_id: by, blocked_id: who }).first());
const isMuted = async (userId, key) => Boolean(await db('chat_prefs').where({ user_id: userId, chat_key: key }).whereNotNull('muted_at').first());

// La personne accepte (bouton, réponse, appel ou abonnement) : discussion normale
async function accept(conversationId, userId) {
  await ensure();
  const done = await db('chat_requests')
    .where({ conversation_id: conversationId, to_user: userId })
    .whereNot('status', 'accepted')
    .update({ status: 'accepted', decided_at: db.fn.now() });
  if (!done) return false;
  // ce qui a été lu pendant l'attente devient visible maintenant
  await db.raw(
    `INSERT INTO message_receipts (message_id, user_id)
     SELECT id, ? FROM messages WHERE conversation_id = ? AND user_id <> ? AND created_at <= NOW()
     ON CONFLICT DO NOTHING`,
    [userId, conversationId, userId]
  ).catch(() => undefined);
  return true;
}

// Avant d'enregistrer un message privé. Renvoie comment prévenir l'autre :
// quiet = aucune notification ; request = c'est une première demande.
async function beforeMessage(conversationId, userId) {
  await ensure();
  const convo = await db('conversations').where({ id: conversationId }).first();
  if (!convo) return { quiet: true };
  const me = Number(userId);
  const to = otherOf(convo, me);
  if (!to || to === me) return { quiet: true, to: null };
  if (await isBlocked(me, to)) return { error: 'Débloque cette personne pour lui écrire.' };
  const row = await db('chat_requests').where({ conversation_id: conversationId }).first();
  if (row && row.status !== 'accepted') {
    if (Number(row.to_user) === me) await accept(conversationId, me);
    else return { quiet: true, to, pending: true }; // déjà prévenu une fois
  } else if (!row) {
    const [written, follows] = await Promise.all([
      db('messages').where({ conversation_id: conversationId }).first('id'),
      db('follows').where({ followerId: to, followingId: me }).first('followerId'),
    ]);
    if (!written && !follows) {
      await db('chat_requests').insert({ conversation_id: conversationId, from_user: me, to_user: to }).onConflict('conversation_id').ignore();
      return { quiet: await isBlocked(to, me), request: true, pending: true, to };
    }
  }
  const quiet = (await isBlocked(to, me)) || (await isMuted(to, `c${conversationId}`));
  return { quiet, to };
}

// Peut-on appeler ? Pas tant que la demande n'est pas acceptée.
async function callRefusal(conversationId, userId) {
  await ensure();
  const convo = await db('conversations').where({ id: conversationId }).first();
  if (!convo) return null;
  const me = Number(userId);
  const to = otherOf(convo, me);
  if (await isBlocked(me, to)) return 'Débloque cette personne pour l’appeler.';
  if (await isBlocked(to, me)) return 'Cette personne n’est pas joignable.';
  const row = await db('chat_requests').where({ conversation_id: conversationId }).first();
  const wait = 'Tu pourras appeler quand la personne aura accepté ta demande.';
  if (row) {
    if (row.status === 'accepted') return null;
    if (Number(row.to_user) !== me) return wait;
    await accept(conversationId, me);
    return null;
  }
  const [written, follows] = await Promise.all([
    db('messages').where({ conversation_id: conversationId }).first('id'),
    db('follows').where({ followerId: to, followingId: me }).first('followerId'),
  ]);
  return written || follows ? null : wait;
}

// Pour un lecteur : quelles discussions privées sont en attente, cachées…
async function viewOf(userId) {
  await ensure();
  const [requests, blocked, prefs] = await Promise.all([
    db('chat_requests').where({ to_user: userId }).whereNot('status', 'accepted').select('conversation_id', 'status'),
    db('chat_blocks').where({ user_id: userId }).pluck('blocked_id'),
    db('chat_prefs').where({ user_id: userId }),
  ]);
  return {
    request: new Map(requests.map((r) => [Number(r.conversation_id), r.status])),
    blocked: new Set(blocked.map(Number)),
    prefs: new Map(prefs.map((p) => [p.chat_key, p])),
  };
}

// L'autre a-t-il lu ? On ne le dit pas tant qu'il n'a pas accepté.
async function hidesReading(conversationId, readerId) {
  await ensure();
  return Boolean(await db('chat_requests').where({ conversation_id: conversationId, to_user: readerId }).whereNot('status', 'accepted').first());
}

// Rafraîchit la liste des discussions des personnes concernées, tout de suite
const memberCache = new Map();
async function membersOf({ conversationId, groupId }) {
  const key = groupId ? `g${groupId}` : `c${conversationId}`;
  const hit = memberCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return hit.ids;
  let ids = [];
  if (groupId) ids = (await db('group_members').where({ group_id: groupId }).limit(500).pluck('user_id')).map(Number);
  else {
    const c = await db('conversations').where({ id: conversationId }).first();
    if (c) ids = [Number(c.sender_id), Number(c.receiver_id)];
  }
  if (memberCache.size > 2000) memberCache.clear();
  memberCache.set(key, { ids, at: Date.now() });
  return ids;
}
async function nudge(io, chat, event = 'inbox:refresh', payload = {}, except = null) {
  try {
    if (!io) return;
    const ids = await membersOf(chat);
    const space = io.of('/messaging');
    ids.filter((id) => id !== Number(except)).forEach((id) => space.to(`user:${id}`).emit(event, {
      key: chat.groupId ? `g${chat.groupId}` : `c${chat.conversationId}`, ...payload,
    }));
  } catch { /* simple confort */ }
}

module.exports = { ensure, accept, beforeMessage, callRefusal, viewOf, hidesReading, isMuted, nudge, otherOf };
