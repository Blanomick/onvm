// ONVM — envois programmés : messages, publications et stories qui partent
// tout seuls à l'heure choisie. Le serveur garde la demande, puis la rejoue
// lui-même au bon moment (avec les mêmes règles que l'envoi normal).
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

const TARGETS = {
  message: { path: '/api/messages/send', format: 'form', owner: 'sender_id' },
  publication: { path: '/api/publications', format: 'json', owner: 'userId' },
  story: { path: '/api/stories', format: 'json', owner: 'userId' },
};
const MAX_DAYS = 60;

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('scheduled_items'))) {
        await db.schema.createTable('scheduled_items', (t) => {
          t.increments('id');
          t.integer('user_id').notNullable().index();
          t.string('kind', 20).notNullable();
          t.jsonb('body').notNullable();
          t.jsonb('preview').nullable();
          t.string('target_key', 40).nullable().index(); // « c12 » / « g4 » pour les messages
          t.timestamp('send_at', { useTz: true }).notNullable().index();
          t.string('status', 12).notNullable().defaultTo('pending');
          t.text('error').nullable();
          t.integer('attempts').notNullable().defaultTo(0);
          t.timestamp('sent_at', { useTz: true }).nullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
        });
      }
    })().catch((error) => { ready = null; throw error; });
  }
  return ready;
}

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !process.env.JWT_SECRET) return null;
  try { return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null; } catch { return null; }
}

const shape = (r) => ({
  id: r.id,
  kind: r.kind,
  sendAt: r.send_at,
  status: r.status,
  error: r.error,
  preview: r.preview || {},
  targetKey: r.target_key,
  createdAt: r.created_at,
  sentAt: r.sent_at,
});

// Programmer
router.post('/', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi pour programmer.' });
  const kind = String(req.body?.kind || '');
  const target = TARGETS[kind];
  if (!target) return res.status(400).json({ error: 'Type inconnu.' });
  const sendAt = new Date(req.body?.sendAt);
  const now = Date.now();
  if (Number.isNaN(sendAt.getTime()) || sendAt.getTime() < now + 30 * 1000) {
    return res.status(400).json({ error: 'Choisis une heure dans le futur.' });
  }
  if (sendAt.getTime() > now + MAX_DAYS * 86400000) {
    return res.status(400).json({ error: `Pas plus de ${MAX_DAYS} jours à l’avance.` });
  }
  const body = req.body?.body && typeof req.body.body === 'object' ? { ...req.body.body } : null;
  if (!body) return res.status(400).json({ error: 'Contenu manquant.' });
  body[target.owner] = userId; // on n'envoie qu'en son propre nom
  if (kind === 'message') body.user_id = userId;
  const targetKey = kind === 'message'
    ? (body.group_id ? `g${Number(body.group_id)}` : body.conversation_id ? `c${Number(body.conversation_id)}` : null)
    : null;
  if (kind === 'message' && !targetKey) return res.status(400).json({ error: 'Discussion inconnue.' });
  try {
    await ensure();
    const [{ n }] = await db('scheduled_items').where({ user_id: userId, status: 'pending' }).count('* as n');
    if (Number(n) >= 100) return res.status(429).json({ error: 'Tu as déjà 100 envois programmés.' });
    const preview = req.body?.preview && typeof req.body.preview === 'object' ? req.body.preview : {};
    const [row] = await db('scheduled_items').insert({
      user_id: userId,
      kind,
      body,
      preview: {
        text: String(preview.text || '').slice(0, 300),
        media: preview.media ? String(preview.media).slice(0, 500) : null,
        mediaType: preview.mediaType ? String(preview.mediaType).slice(0, 20) : null,
        target: preview.target ? String(preview.target).slice(0, 80) : null,
      },
      target_key: targetKey,
      send_at: sendAt,
    }).returning('*');
    return res.status(201).json(shape(row));
  } catch (error) {
    console.error('[PROGRAMMÉ]', error.message);
    return res.status(500).json({ error: 'Programmation impossible.' });
  }
});

// Mes envois programmés (option : une discussion précise)
router.get('/', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    let q = db('scheduled_items').where({ user_id: userId })
      .where((b) => b.where('status', 'pending').orWhere((o) => o.where('status', 'failed').where('send_at', '>', db.raw("NOW() - INTERVAL '3 days'"))))
      .orderBy('send_at', 'asc').limit(200);
    if (req.query.target) q = q.where('target_key', String(req.query.target));
    if (req.query.kind) q = q.where('kind', String(req.query.kind));
    return res.json((await q).map(shape));
  } catch (error) {
    return res.status(500).json({ error: 'Liste indisponible.' });
  }
});

// Changer l'heure, ou envoyer tout de suite (sendAt = "now")
router.patch('/:id', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const row = await db('scheduled_items').where({ id: Number(req.params.id), user_id: userId }).first();
    if (!row || !['pending', 'failed'].includes(row.status)) return res.status(404).json({ error: 'Envoi introuvable.' });
    const when = req.body?.sendAt === 'now' ? new Date() : new Date(req.body?.sendAt);
    if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'Heure invalide.' });
    const patch = { send_at: when, status: 'pending', error: null, attempts: 0 };
    if (typeof req.body?.text === 'string' && row.kind === 'message') {
      patch.body = { ...row.body, content: req.body.text.slice(0, 5000) };
      patch.preview = { ...(row.preview || {}), text: req.body.text.slice(0, 300) };
    }
    const [updated] = await db('scheduled_items').where({ id: row.id }).update(patch).returning('*');
    if (req.body?.sendAt === 'now') setTimeout(runDue, 200);
    return res.json(shape(updated));
  } catch (error) {
    return res.status(500).json({ error: 'Modification impossible.' });
  }
});

router.delete('/:id', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const n = await db('scheduled_items')
      .where({ id: Number(req.params.id), user_id: userId })
      .whereIn('status', ['pending', 'failed'])
      .update({ status: 'cancelled' });
    if (!n) return res.status(404).json({ error: 'Envoi introuvable.' });
    return res.json({ ok: true });
  } catch (error) {
    return res.status(500).json({ error: 'Annulation impossible.' });
  }
});

// --- Le facteur : toutes les 20 s, il envoie ce qui est à l'heure ----------
let running = false;
async function deliver(row) {
  const target = TARGETS[row.kind];
  const token = jwt.sign({ id: row.user_id }, process.env.JWT_SECRET, { expiresIn: '5m' });
  const url = `http://127.0.0.1:${process.env.PORT || 5000}${target.path}`;
  let init;
  if (target.format === 'form') {
    const form = new FormData();
    Object.entries(row.body || {}).forEach(([k, v]) => {
      if (v === undefined || v === null) return;
      form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    });
    init = { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'X-Onvm-Scheduled': '1' }, body: form };
  } else {
    init = {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Onvm-Scheduled': '1' },
      body: JSON.stringify(row.body || {}),
    };
  }
  const response = await fetch(url, init);
  const text = await response.text();
  if (!response.ok) {
    let msg = text;
    try { const j = JSON.parse(text); msg = j.error || j.message || text; } catch { /* texte brut */ }
    throw new Error(String(msg || `Erreur ${response.status}`).slice(0, 300));
  }
}

async function runDue() {
  if (running || !process.env.JWT_SECRET) return;
  running = true;
  try {
    await ensure();
    const due = await db('scheduled_items')
      .where('status', 'pending')
      .where('send_at', '<=', db.fn.now())
      .orderBy('send_at', 'asc')
      .limit(20);
    for (const row of due) {
      // on « réserve » la ligne pour ne jamais l'envoyer deux fois
      const taken = await db('scheduled_items').where({ id: row.id, status: 'pending' }).update({ status: 'sending', attempts: row.attempts + 1 });
      if (!taken) continue;
      try {
        await deliver(row);
        await db('scheduled_items').where({ id: row.id }).update({ status: 'sent', sent_at: db.fn.now(), error: null });
      } catch (error) {
        const retry = row.attempts + 1 < 3;
        await db('scheduled_items').where({ id: row.id }).update({
          status: retry ? 'pending' : 'failed',
          send_at: retry ? new Date(Date.now() + 60 * 1000) : row.send_at,
          error: error.message,
        });
        if (!retry) {
          db('notifications').insert({
            user_id: row.user_id, actor_id: row.user_id, type: 'scheduled_failed', entity_type: 'scheduled',
            entity_id: row.id, metadata: { kind: row.kind, error: error.message, text: row.preview?.text || '' },
          }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
        }
      }
    }
    // une ligne restée « sending » (redémarrage du serveur) repart
    await db('scheduled_items').where('status', 'sending')
      .where('send_at', '<', db.raw("NOW() - INTERVAL '10 minutes'"))
      .update({ status: 'pending' }).catch(() => {});
  } catch (error) {
    console.warn('[PROGRAMMÉ facteur]', error.message);
  } finally {
    running = false;
  }
}

function startScheduler() {
  setTimeout(runDue, 15 * 1000);
  setInterval(runDue, 20 * 1000);
}

module.exports = router;
module.exports.startScheduler = startScheduler;
