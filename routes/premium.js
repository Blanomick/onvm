// ONVM Premium : abonnement, médias réservés, quota de téléchargements,
// téléchargements payants (50 F / 100 F) et portefeuille.
const express = require('express');
const jwt = require('jsonwebtoken');
const db = require('../db');

const router = express.Router();

const CFG = {
  month: Number(process.env.PREMIUM_MONTH || 2000),
  year: Number(process.env.PREMIUM_YEAR || 18000),
  freeImages: Number(process.env.FREE_IMAGES || 20),
  freeVideos: Number(process.env.FREE_VIDEOS || 10),
  priceImage: Number(process.env.PRICE_IMAGE || 50),
  priceVideo: Number(process.env.PRICE_VIDEO || 100),
  creatorShare: Math.min(1, Math.max(0, Number(process.env.CREATOR_SHARE ?? 0.5))),
  rechargeInfo: String(process.env.RECHARGE_INFO || ''),
};

// ---------------------------------------------------------------------------
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('premium_subs'))) {
        await db.schema.createTable('premium_subs', (t) => {
          t.integer('user_id').primary();
          t.string('plan', 10).notNullable().defaultTo('month');
          t.timestamp('expires_at', { useTz: true }).notNullable();
          t.boolean('auto_renew').notNullable().defaultTo(true);
          t.timestamp('updated_at', { useTz: true }).defaultTo(db.fn.now());
        });
      }
      if (!(await db.schema.hasTable('onvm_wallet'))) {
        await db.schema.createTable('onvm_wallet', (t) => {
          t.integer('user_id').primary();
          t.integer('balance').notNullable().defaultTo(0);
          t.timestamp('updated_at', { useTz: true }).defaultTo(db.fn.now());
        });
      }
      if (!(await db.schema.hasTable('wallet_tx'))) {
        await db.schema.createTable('wallet_tx', (t) => {
          t.increments('id');
          t.integer('user_id').notNullable().index();
          t.string('type', 30).notNullable(); // recharge | premium | download | earning | admin
          t.integer('amount').notNullable(); // + crédit, − débit
          t.string('label', 160).nullable();
          t.jsonb('meta').nullable();
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
        });
      }
      if (!(await db.schema.hasTable('media_downloads'))) {
        await db.schema.createTable('media_downloads', (t) => {
          t.increments('id');
          t.integer('user_id').notNullable().index();
          t.integer('publication_id').nullable();
          t.string('media_url', 600).notNullable();
          t.string('kind', 10).notNullable();
          t.string('month', 7).notNullable();
          t.integer('paid').notNullable().defaultTo(0);
          t.timestamp('created_at', { useTz: true }).defaultTo(db.fn.now());
          t.unique(['user_id', 'media_url']);
        });
      }
      const cols = await db('publications').columnInfo();
      if (!cols.allow_download) {
        await db.schema.alterTable('publications', (t) => t.boolean('allow_download').notNullable().defaultTo(true));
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

async function isAdmin(userId) {
  if (!userId) return false;
  const list = String(process.env.ADMIN_USER_IDS || '28').split(',').map((x) => Number(x.trim())).filter(Boolean);
  if (list.includes(Number(userId))) return true;
  try {
    const row = await db('users').where({ id: userId }).first('isAdmin');
    return Boolean(row?.isAdmin);
  } catch {
    return false;
  }
}

const month = () => new Date().toISOString().slice(0, 7);

// --- Statut Premium (avec petit cache) -------------------------------------
const cache = new Map(); // id → { premium, at }
async function premiumMap(ids) {
  await ensure();
  const want = [...new Set(ids.map(Number).filter(Boolean))];
  const out = new Map();
  const missing = [];
  want.forEach((id) => {
    const c = cache.get(id);
    if (c && Date.now() - c.at < 60 * 1000) out.set(id, c.premium);
    else missing.push(id);
  });
  if (missing.length) {
    const rows = await db('premium_subs').whereIn('user_id', missing).where('expires_at', '>', db.fn.now()).pluck('user_id');
    const set = new Set(rows.map(Number));
    missing.forEach((id) => {
      const premium = set.has(id);
      cache.set(id, { premium, at: Date.now() });
      out.set(id, premium);
    });
  }
  return out;
}
const forget = (id) => cache.delete(Number(id));

async function isPremium(id) {
  if (!id) return false;
  return (await premiumMap([id])).get(Number(id)) || false;
}

// --- Portefeuille ------------------------------------------------------------
async function balanceOf(userId, trx = db) {
  await ensure();
  let row = await trx('onvm_wallet').where({ user_id: userId }).first();
  if (!row) {
    await trx('onvm_wallet').insert({ user_id: userId, balance: 0 }).onConflict('user_id').ignore();
    row = { balance: 0 };
  }
  return Number(row.balance) || 0;
}

async function move(trx, userId, amount, type, label, meta = null) {
  await trx('onvm_wallet').insert({ user_id: userId, balance: 0 }).onConflict('user_id').ignore();
  if (amount < 0) {
    const n = await trx('onvm_wallet').where({ user_id: userId }).where('balance', '>=', -amount)
      .update({ balance: trx.raw('balance + ?', [amount]), updated_at: trx.fn.now() });
    if (!n) {
      const err = new Error('Solde insuffisant.');
      err.code = 'FUNDS';
      throw err;
    }
  } else {
    await trx('onvm_wallet').where({ user_id: userId }).update({ balance: trx.raw('balance + ?', [amount]), updated_at: trx.fn.now() });
  }
  await trx('wallet_tx').insert({ user_id: userId, type, amount, label, meta });
}

// --- Médias verrouillés pour les comptes gratuits ----------------------------
function blurUrl(url, kind) {
  if (!/^https:\/\/res\.cloudinary\.com\/[^/]+\/(image|video)\/upload\//.test(String(url || ''))) return null;
  if (kind === 'video' || /\/video\/upload\//.test(url)) {
    return url.replace('/video/upload/', '/video/upload/so_0,f_jpg,e_blur:2000,q_auto:low,w_360/').replace(/\.(mp4|mov|webm|m4v)(\?|$)/i, '.jpg$2');
  }
  return url.replace('/image/upload/', '/image/upload/e_blur:2000,q_auto:low,w_360/');
}

function kindOf(item) {
  const k = String(item?.kind || item?.type || item?.resource_type || '').toLowerCase();
  if (k.includes('video')) return 'video';
  if (k.includes('audio')) return 'audio';
  if (/\.(mp4|mov|webm|m4v)(\?|$)/i.test(item?.url || '') || /\/video\/upload\//.test(item?.url || '')) return 'video';
  return 'image';
}

// Remplace les médias des comptes Premium par une version floutée
// quand la personne qui regarde n'est pas Premium.
async function gateMedia(publications, viewerId) {
  try {
    await ensure();
    const list = Array.isArray(publications) ? publications : [];
    if (!list.length) return publications;
    const authors = list.map((p) => Number(p.userId || p.user_id)).filter(Boolean);
    const map = await premiumMap([...authors, viewerId].filter(Boolean));
    const viewerPremium = viewerId ? map.get(Number(viewerId)) : false;
    for (const p of list) {
      const author = Number(p.userId || p.user_id);
      p.authorPremium = Boolean(map.get(author));
      p.allowDownload = p.allow_download !== false;
      if (!p.authorPremium || viewerPremium || (viewerId && Number(viewerId) === author)) continue;
      const media = Array.isArray(p.media) ? p.media : [];
      if (!media.length) continue;
      p.media = media.map((m) => {
        const kind = kindOf(m);
        return { locked: true, kind, blurUrl: blurUrl(m.url, kind), duration: m.duration || null };
      });
      p.locked = true;
    }
  } catch (error) {
    console.warn('[PREMIUM gate]', error.message);
  }
  return publications;
}

// ---------------------------------------------------------------------------
router.get('/config', (req, res) => res.json(CFG));

router.get('/status', async (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(Number).filter(Boolean).slice(0, 200);
  try {
    const map = await premiumMap(ids);
    res.set('Cache-Control', 'public, max-age=60');
    return res.json(Object.fromEntries([...map.entries()].map(([k, v]) => [k, v])));
  } catch {
    return res.json({});
  }
});

async function quota(userId) {
  const rows = await db('media_downloads').where({ user_id: userId, month: month(), paid: 0 })
    .groupBy('kind').select('kind').count('* as n');
  const used = Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
  return {
    month: month(),
    images: { used: used.image || 0, free: CFG.freeImages },
    videos: { used: used.video || 0, free: CFG.freeVideos },
  };
}

router.get('/me', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const sub = await db('premium_subs').where({ user_id: userId }).first();
    const active = Boolean(sub && new Date(sub.expires_at) > new Date());
    return res.json({
      premium: { active, plan: sub?.plan || null, expiresAt: sub?.expires_at || null, autoRenew: sub ? sub.auto_renew : false },
      balance: await balanceOf(userId),
      quota: await quota(userId),
      prices: CFG,
      admin: await isAdmin(userId),
    });
  } catch (error) {
    console.error('[PREMIUM me]', error.message);
    return res.status(500).json({ error: 'Premium indisponible.' });
  }
});

router.get('/history', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    return res.json(await db('wallet_tx').where({ user_id: userId }).orderBy('id', 'desc').limit(100));
  } catch {
    return res.json([]);
  }
});

async function subscribe(userId, plan) {
  const price = plan === 'year' ? CFG.year : CFG.month;
  const days = plan === 'year' ? 365 : 30;
  await db.transaction(async (trx) => {
    await move(trx, userId, -price, 'premium', plan === 'year' ? 'ONVM Premium · 1 an' : 'ONVM Premium · 1 mois', { plan });
    const sub = await trx('premium_subs').where({ user_id: userId }).first();
    const start = sub && new Date(sub.expires_at) > new Date() ? new Date(sub.expires_at) : new Date();
    const expires = new Date(start.getTime() + days * 86400000);
    await trx('premium_subs').insert({ user_id: userId, plan, expires_at: expires, auto_renew: true, updated_at: trx.fn.now() })
      .onConflict('user_id').merge({ plan, expires_at: expires, auto_renew: true, updated_at: trx.fn.now() });
  });
  forget(userId);
}

router.post('/subscribe', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  const plan = req.body?.plan === 'year' ? 'year' : 'month';
  try {
    await ensure();
    await subscribe(userId, plan);
    return res.json({ ok: true });
  } catch (error) {
    if (error.code === 'FUNDS') {
      return res.status(402).json({ error: 'Solde insuffisant. Recharge ton portefeuille.', needs: plan === 'year' ? CFG.year : CFG.month, balance: await balanceOf(userId) });
    }
    console.error('[PREMIUM subscribe]', error.message);
    return res.status(500).json({ error: 'Abonnement impossible.' });
  }
});

router.post('/auto-renew', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  await ensure();
  await db('premium_subs').where({ user_id: userId }).update({ auto_renew: Boolean(req.body?.on), updated_at: db.fn.now() });
  return res.json({ ok: true });
});

// --- Téléchargement d'un média de publication --------------------------------
router.post('/download', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Connecte-toi pour télécharger.' });
  const pubId = Number(req.body?.publicationId) || null;
  const mediaUrl = String(req.body?.mediaUrl || '').slice(0, 600);
  if (!pubId || !/^https?:\/\//.test(mediaUrl)) return res.status(400).json({ error: 'Média inconnu.' });
  try {
    await ensure();
    const pub = await db('publications').where({ id: pubId }).first();
    if (!pub) return res.status(404).json({ error: 'Publication introuvable.' });
    const author = Number(pub.userId || pub.user_id);
    const own = author === userId;
    // le média doit appartenir à la publication
    const raw = typeof pub.media === 'string' ? pub.media : JSON.stringify(pub.media || '');
    if (!raw.includes(mediaUrl.split('?')[0].split('/').pop())) return res.status(400).json({ error: 'Ce média n’appartient pas à la publication.' });
    if (!own && !(await require('../utils/postFlags').sharePrefs(author)).gallery) {
      return res.status(403).json({ error: 'Le créateur a désactivé le téléchargement.', blocked: true });
    }
    if (!own && pub.allow_download === false) return res.status(403).json({ error: 'Le créateur a désactivé le téléchargement.', blocked: true });

    const map = await premiumMap([author, userId]);
    const viewerPremium = map.get(userId);
    if (!own && map.get(author) && !viewerPremium) {
      return res.status(403).json({ error: 'Contenu réservé aux membres Premium.', premiumRequired: true });
    }
    const kind = /\/video\/upload\/|\.(mp4|mov|webm|m4v)(\?|$)/i.test(mediaUrl) ? 'video' : 'image';
    const done = await db('media_downloads').where({ user_id: userId, media_url: mediaUrl }).first();
    if (done || own || viewerPremium) {
      if (!done) await db('media_downloads').insert({ user_id: userId, publication_id: pubId, media_url: mediaUrl, kind, month: month(), paid: -1 }).onConflict(['user_id', 'media_url']).ignore();
      return res.json({ ok: true, charged: 0, quota: await quota(userId) });
    }
    const q = await quota(userId);
    const left = kind === 'video' ? q.videos.free - q.videos.used : q.images.free - q.images.used;
    if (left > 0) {
      await db('media_downloads').insert({ user_id: userId, publication_id: pubId, media_url: mediaUrl, kind, month: month(), paid: 0 }).onConflict(['user_id', 'media_url']).ignore();
      return res.json({ ok: true, charged: 0, freeLeft: left - 1, quota: await quota(userId) });
    }
    const price = kind === 'video' ? CFG.priceVideo : CFG.priceImage;
    if (!req.body?.confirm) {
      return res.status(402).json({ needsPayment: true, price, kind, balance: await balanceOf(userId), quota: q });
    }
    const share = Math.floor(price * CFG.creatorShare);
    await db.transaction(async (trx) => {
      await move(trx, userId, -price, 'download', kind === 'video' ? 'Téléchargement d’une vidéo' : 'Téléchargement d’une image', { publicationId: pubId, author });
      if (share > 0 && author) await move(trx, author, share, 'earning', 'Ton contenu a été téléchargé', { publicationId: pubId, from: userId, kind });
      await trx('media_downloads').insert({ user_id: userId, publication_id: pubId, media_url: mediaUrl, kind, month: month(), paid: price });
    });
    return res.json({ ok: true, charged: price, balance: await balanceOf(userId), quota: await quota(userId) });
  } catch (error) {
    if (error.code === 'FUNDS') return res.status(402).json({ needsPayment: true, insufficient: true, error: 'Solde insuffisant. Recharge ton portefeuille.', balance: await balanceOf(userId) });
    console.error('[PREMIUM download]', error.message);
    return res.status(500).json({ error: 'Téléchargement impossible.' });
  }
});

// Le créateur autorise ou interdit le téléchargement d'une publication
router.put('/publication/:id/download', async (req, res) => {
  const userId = me(req);
  if (!userId) return res.status(401).json({ error: 'Reconnecte-toi.' });
  try {
    await ensure();
    const pub = await db('publications').where({ id: Number(req.params.id) }).first();
    if (!pub || Number(pub.userId || pub.user_id) !== userId) return res.status(403).json({ error: 'Seul le créateur peut changer ça.' });
    await db('publications').where({ id: pub.id }).update({ allow_download: Boolean(req.body?.allow) });
    return res.json({ ok: true, allowDownload: Boolean(req.body?.allow) });
  } catch (error) {
    return res.status(500).json({ error: 'Modification impossible.' });
  }
});

// --- Administration : recharger un solde, offrir du Premium -------------------
router.get('/admin/users', async (req, res) => {
  const userId = me(req);
  if (!(await isAdmin(userId))) return res.status(403).json({ error: 'Réservé à l’administration ONVM.' });
  await ensure();
  const q = String(req.query.q || '').trim();
  const rows = await db('users as u')
    .leftJoin('onvm_wallet as w', 'w.user_id', 'u.id')
    .leftJoin('premium_subs as p', 'p.user_id', 'u.id')
    .select('u.id', 'u.username', 'u.profilePicture', 'w.balance', 'p.expires_at')
    .modify((b) => { if (q) b.where('u.username', 'ILIKE', `%${q.replace(/[%_]/g, '')}%`); })
    .orderBy('u.username').limit(30);
  return res.json(rows.map((r) => ({ ...r, balance: Number(r.balance) || 0, premium: Boolean(r.expires_at && new Date(r.expires_at) > new Date()) })));
});

router.post('/admin/credit', async (req, res) => {
  const adminId = me(req);
  if (!(await isAdmin(adminId))) return res.status(403).json({ error: 'Réservé à l’administration ONVM.' });
  const target = Number(req.body?.userId);
  const amount = Math.round(Number(req.body?.amount));
  if (!target || !amount || Math.abs(amount) > 1000000) return res.status(400).json({ error: 'Montant invalide.' });
  try {
    await ensure();
    await db.transaction((trx) => move(trx, target, amount, amount > 0 ? 'recharge' : 'admin',
      amount > 0 ? `Recharge ${String(req.body?.note || 'Mobile Money').slice(0, 60)}` : `Correction · ${String(req.body?.note || '').slice(0, 60)}`,
      { by: adminId }));
    db('notifications').insert({
      user_id: target, actor_id: adminId, type: 'wallet_credit', entity_type: 'wallet', entity_id: Date.now() % 2147483647,
      metadata: { amount },
    }).catch(() => {});
    return res.json({ ok: true, balance: await balanceOf(target) });
  } catch (error) {
    if (error.code === 'FUNDS') return res.status(400).json({ error: 'Le solde deviendrait négatif.' });
    return res.status(500).json({ error: 'Recharge impossible.' });
  }
});

router.post('/admin/premium', async (req, res) => {
  const adminId = me(req);
  if (!(await isAdmin(adminId))) return res.status(403).json({ error: 'Réservé à l’administration ONVM.' });
  const target = Number(req.body?.userId);
  const days = Math.round(Number(req.body?.days));
  if (!target || !days || Math.abs(days) > 3650) return res.status(400).json({ error: 'Durée invalide.' });
  await ensure();
  const sub = await db('premium_subs').where({ user_id: target }).first();
  const start = sub && new Date(sub.expires_at) > new Date() ? new Date(sub.expires_at) : new Date();
  const expires = new Date(start.getTime() + days * 86400000);
  await db('premium_subs').insert({ user_id: target, plan: 'gift', expires_at: expires, auto_renew: false })
    .onConflict('user_id').merge({ expires_at: expires, updated_at: db.fn.now() });
  forget(target);
  return res.json({ ok: true, expiresAt: expires });
});

// --- Renouvellement automatique (toutes les heures) --------------------------
async function renewDue() {
  try {
    await ensure();
    const due = await db('premium_subs').where('auto_renew', true).whereIn('plan', ['month', 'year'])
      .where('expires_at', '<', db.raw("NOW() + INTERVAL '1 hour'")).limit(100);
    for (const sub of due) {
      try {
        await subscribe(sub.user_id, sub.plan);
      } catch (error) {
        if (error.code === 'FUNDS') {
          await db('premium_subs').where({ user_id: sub.user_id }).update({ auto_renew: false });
          db('notifications').insert({
            user_id: sub.user_id, actor_id: sub.user_id, type: 'premium_expired', entity_type: 'premium',
            entity_id: Math.floor(Date.now() / 86400000), metadata: {},
          }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
        }
      }
    }
  } catch (error) {
    console.warn('[PREMIUM renouvellement]', error.message);
  }
}

function startPremium() {
  setTimeout(renewDue, 30 * 1000);
  setInterval(renewDue, 60 * 60 * 1000);
}

module.exports = router;
module.exports.gateMedia = gateMedia;
module.exports.ensureReady = ensure;
module.exports.isPremium = isPremium;
module.exports.isAdmin = isAdmin;
module.exports.startPremium = startPremium;
