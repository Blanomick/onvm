// Nouveau profil : publications complètes, épinglées, archives, partages,
// j'aime, collections d'enregistrements, vues, statistiques, statut WhatsApp.
const express = require('express');
const jwt = require('jsonwebtoken');
const path = require('path');
const cloudinary = require('cloudinary').v2;
const db = require('../db');
const { ensureFlags, archivedIds, forgetArchived, sharePrefs } = require('../utils/postFlags');
const { videoPlan, imagePlan, BLACK } = require('../utils/brandMedia');
const { videoSign, imageSign } = require('../utils/dustSign');

const router = express.Router();
const pubs = () => require('./publications');

function me(req) {
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token || !process.env.JWT_SECRET) return null;
  try { return Number(jwt.verify(token, process.env.JWT_SECRET)?.id) || null; } catch { return null; }
}

// Toutes les routes : tables prêtes, erreurs propres
const route = (needLogin, fn) => async (req, res) => {
  try {
    req.me = me(req);
    if (needLogin && !req.me) return res.status(401).json({ error: 'Reconnecte-toi.' });
    await ensureFlags();
    return await fn(req, res);
  } catch (error) {
    console.error('[PROFIL+]', req.method, req.path, error.message);
    return res.status(500).json({ error: 'Action impossible pour le moment.' });
  }
};

const FIELDS = [
  'publications.id', 'publications.userId', 'publications.content', 'publications.media', 'publications.mediatype',
  'publications.created_at', 'publications.allow_download', 'users.username', 'users.profilePicture',
];
const basePosts = () => db('publications').leftJoin('users', 'publications.userId', 'users.id').select(FIELDS);
const count = async (q) => Number((await q.count({ n: '*' }).first())?.n) || 0;

async function mine(req, res) {
  const id = Number(req.params.id) || 0;
  const pub = id ? await db('publications').where({ id }).first() : null;
  if (!pub) { res.status(404).json({ error: 'Publication introuvable.' }); return null; }
  if (Number(pub.userId) !== req.me) { res.status(403).json({ error: 'Cette publication n’est pas à toi.' }); return null; }
  return pub;
}

async function viewsOf(ids) {
  if (!ids.length) return new Map();
  const rows = await db('post_views').whereIn('publication_id', ids).groupBy('publication_id').select('publication_id').count({ n: '*' });
  return new Map(rows.map((r) => [Number(r.publication_id), Number(r.n)]));
}

/* ---------- En-tête du profil ---------- */
router.get('/user/:id/summary', route(false, async (req, res) => {
  const id = Number(req.params.id) || 0;
  const archived = await archivedIds();
  const [followers, following, likes, posts] = await Promise.all([
    count(db('follows').where({ followingId: id })),
    count(db('follows').where({ followerId: id })),
    count(db('likes').join('publications', 'likes.publicationId', 'publications.id').where('publications.userId', id)),
    count(db('publications').where({ userId: id }).whereNotIn('id', archived)),
  ]);
  // Personnes que je suis et qui suivent aussi ce profil
  let mutual = { total: 0, people: [] };
  if (req.me && req.me !== id) {
    const known = db('follows').where({ followerId: req.me }).select('followingId');
    const rows = await db('follows').join('users', 'follows.followerId', 'users.id')
      .where('follows.followingId', id).whereIn('follows.followerId', known).whereNot('follows.followerId', req.me)
      .select('users.id', 'users.username', 'users.profilePicture').limit(200);
    mutual = { total: rows.length, people: rows.slice(0, 3) };
  }
  res.json({ followers, following, likes, posts, mutual });
}));

router.get('/user/:id/posts', route(false, async (req, res) => {
  const id = Number(req.params.id) || 0;
  const own = req.me === id;
  const rows = await basePosts().where('publications.userId', id)
    .whereNotIn('publications.id', await archivedIds())
    .orderBy('publications.created_at', 'desc').limit(200);
  const pins = await db('post_flags').where({ user_id: id }).whereNotNull('pinned_at').select('publication_id', 'pinned_at');
  const pinned = new Map(pins.map((p) => [Number(p.publication_id), new Date(p.pinned_at).getTime()]));
  rows.forEach((p) => { p.pinned = pinned.has(p.id); });
  rows.sort((a, b) => (pinned.get(b.id) || 0) - (pinned.get(a.id) || 0));
  if (own) {
    const views = await viewsOf(rows.map((p) => p.id));
    rows.forEach((p) => { p.views = views.get(p.id) || 0; });
  }
  res.json(await pubs().hydratePublications(rows, req.me));
}));

router.get('/user/:id/shares', route(false, async (req, res) => {
  const rows = await basePosts().join('retweets', 'retweets.publicationId', 'publications.id')
    .where('retweets.userId', Number(req.params.id) || 0)
    .whereNotIn('publications.id', await archivedIds())
    .orderBy('retweets.id', 'desc').limit(100);
  res.json(await pubs().hydratePublications(rows, req.me));
}));

/* ---------- Mes listes privées ---------- */
router.get('/me/likes', route(true, async (req, res) => {
  const rows = await basePosts().join('likes', 'likes.publicationId', 'publications.id')
    .where('likes.userId', req.me)
    .whereNotIn('publications.id', await archivedIds())
    .orderBy('likes.id', 'desc').limit(100);
  const seen = new Set();
  const list = rows.filter((p) => !seen.has(p.id) && seen.add(p.id));
  res.json(await pubs().hydratePublications(list, req.me));
}));

router.get('/me/archived', route(true, async (req, res) => {
  const rows = await basePosts().join('post_flags', 'post_flags.publication_id', 'publications.id')
    .where('publications.userId', req.me).whereNotNull('post_flags.archived_at')
    .orderBy('post_flags.archived_at', 'desc').limit(200);
  res.json(await pubs().hydratePublications(rows, req.me));
}));

/* ---------- Épingler / archiver ---------- */
router.put('/posts/:id/pin', route(true, async (req, res) => {
  const pub = await mine(req, res);
  if (!pub) return undefined;
  const on = Boolean(req.body?.on);
  if (on) {
    const n = await count(db('post_flags').where({ user_id: req.me }).whereNotNull('pinned_at').whereNull('archived_at').whereNot('publication_id', pub.id));
    if (n >= 3) return res.status(400).json({ error: 'Tu as déjà 3 publications épinglées. Retires-en une d’abord.' });
  }
  const pinned_at = on ? new Date() : null;
  await db('post_flags').insert({ publication_id: pub.id, user_id: req.me, pinned_at }).onConflict('publication_id').merge({ pinned_at });
  return res.json({ ok: true, pinned: on });
}));

router.put('/posts/:id/archive', route(true, async (req, res) => {
  const pub = await mine(req, res);
  if (!pub) return undefined;
  const archived_at = req.body?.on ? new Date() : null;
  await db('post_flags').insert({ publication_id: pub.id, user_id: req.me, archived_at }).onConflict('publication_id').merge({ archived_at, pinned_at: null });
  forgetArchived();
  return res.json({ ok: true, archived: Boolean(archived_at) });
}));

/* ---------- Collections d'enregistrements ---------- */
const cleanName = (v) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, 40);

async function removeFromCollections(userId, publicationId) {
  try {
    await ensureFlags();
    await db('save_collection_items').where({ publication_id: publicationId })
      .whereIn('collection_id', db('save_collections').where({ user_id: userId }).select('id')).del();
  } catch (error) {
    console.warn('[COLLECTIONS]', error.message);
  }
}

router.get('/collections', route(true, async (req, res) => {
  const pubId = Number(req.query.publicationId) || null;
  const saves = db.schema.hasTable('video_saves');
  if (!(await saves)) return res.json({ all: { count: 0, covers: [] }, collections: [], archived: 0 });
  const rows = await db('video_saves').join('publications', 'video_saves.publication_id', 'publications.id')
    .where('video_saves.user_id', req.me).whereNotIn('publications.id', await archivedIds())
    .orderBy('video_saves.created_at', 'desc')
    .select('publications.id', 'publications.userId', 'publications.content', 'publications.media', 'publications.mediatype');
  rows.forEach((p) => { p.media = pubs().parseMedia(p); });
  await require('./premium').gateMedia(rows, req.me); // contenus Premium : aperçu flouté
  const byId = new Map(rows.map((p) => [Number(p.id), p]));
  const cover = (p) => {
    const m = p.media.find((x) => x && (x.url || x.blurUrl) && !/audio/i.test(x.kind || ''));
    return m ? { url: m.url || m.blurUrl, kind: m.url ? m.kind : 'image' } : { text: String(p.content || '').slice(0, 60) };
  };
  const cols = await db('save_collections').where({ user_id: req.me }).orderBy('id', 'asc');
  const items = cols.length
    ? await db('save_collection_items').whereIn('collection_id', cols.map((c) => c.id)).orderBy('created_at', 'desc')
    : [];
  const list = cols.map((c) => {
    const posts = items.filter((i) => i.collection_id === c.id).map((i) => byId.get(Number(i.publication_id))).filter(Boolean);
    return { id: c.id, name: c.name, count: posts.length, covers: posts.slice(0, 3).map(cover), has: pubId ? posts.some((p) => Number(p.id) === pubId) : undefined };
  });
  const archived = await count(db('post_flags').where({ user_id: req.me }).whereNotNull('archived_at'));
  return res.json({ all: { count: rows.length, covers: rows.slice(0, 3).map(cover) }, collections: list, archived });
}));

router.post('/collections', route(true, async (req, res) => {
  const name = cleanName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Donne un nom à ta collection.' });
  if ((await count(db('save_collections').where({ user_id: req.me }))) >= 50) return res.status(400).json({ error: 'Tu as déjà 50 collections.' });
  const same = await db('save_collections').where({ user_id: req.me }).whereRaw('LOWER(name) = LOWER(?)', [name]).first();
  if (same) return res.status(400).json({ error: 'Tu as déjà une collection avec ce nom.' });
  const [row] = await db('save_collections').insert({ user_id: req.me, name }).returning(['id', 'name']);
  return res.json({ ...row, count: 0, covers: [] });
}));

async function myCollection(req, res) {
  const col = await db('save_collections').where({ id: Number(req.params.id) || 0, user_id: req.me }).first();
  if (!col) res.status(404).json({ error: 'Collection introuvable.' });
  return col;
}

router.put('/collections/:id', route(true, async (req, res) => {
  const col = await myCollection(req, res);
  if (!col) return undefined;
  const name = cleanName(req.body?.name);
  if (!name) return res.status(400).json({ error: 'Donne un nom à ta collection.' });
  await db('save_collections').where({ id: col.id }).update({ name });
  return res.json({ ok: true, name });
}));

router.delete('/collections/:id', route(true, async (req, res) => {
  const col = await myCollection(req, res);
  if (!col) return undefined;
  await db('save_collection_items').where({ collection_id: col.id }).del();
  await db('save_collections').where({ id: col.id }).del();
  return res.json({ ok: true }); // les publications restent dans « Tout »
}));

router.get('/collections/:id/posts', route(true, async (req, res) => {
  const col = await myCollection(req, res);
  if (!col) return undefined;
  const rows = await basePosts().join('save_collection_items as i', 'i.publication_id', 'publications.id')
    .where('i.collection_id', col.id).whereNotIn('publications.id', await archivedIds())
    .orderBy('i.created_at', 'desc').limit(200);
  return res.json({ name: col.name, posts: await pubs().hydratePublications(rows, req.me) });
}));

// Choisir dans quelles collections ranger une publication gardée
router.put('/saves/:id', route(true, async (req, res) => {
  const pubId = Number(req.params.id) || 0;
  if (!(await db('publications').where({ id: pubId }).first('id'))) return res.status(404).json({ error: 'Publication introuvable.' });
  const wanted = (Array.isArray(req.body?.collections) ? req.body.collections : []).map(Number).filter(Boolean);
  const own = (await db('save_collections').where({ user_id: req.me }).pluck('id')).map(Number);
  const keep = own.filter((id) => wanted.includes(id));
  await db('video_saves').insert({ user_id: req.me, publication_id: pubId }).onConflict(['user_id', 'publication_id']).ignore();
  await db('save_collection_items').where({ publication_id: pubId }).whereIn('collection_id', own.filter((id) => !keep.includes(id))).del();
  if (keep.length) {
    await db('save_collection_items').insert(keep.map((collection_id) => ({ collection_id, publication_id: pubId })))
      .onConflict(['collection_id', 'publication_id']).ignore();
  }
  return res.json({ ok: true });
}));

/* ---------- Vues et statistiques ---------- */
router.post('/views', route(true, async (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean))].slice(0, 60);
  if (!ids.length) return res.json({ ok: true });
  const rows = await db('publications').whereIn('id', ids).whereNot('userId', req.me).pluck('id');
  const day = new Date().toISOString().slice(0, 10);
  if (rows.length) {
    await db('post_views').insert(rows.map((publication_id) => ({ publication_id, user_id: req.me, day })))
      .onConflict(['publication_id', 'user_id', 'day']).ignore();
  }
  return res.json({ ok: true });
}));

const dayAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

router.get('/me/stats', route(true, async (req, res) => {
  const from = dayAgo(6);
  const views = () => db('post_views').join('publications', 'post_views.publication_id', 'publications.id').where('publications.userId', req.me);
  const byDay = await views().where('day', '>=', from).groupBy('day').select(db.raw("to_char(day, 'YYYY-MM-DD') as d")).count({ n: '*' });
  const map = new Map(byDay.map((r) => [r.d, Number(r.n)]));
  const days = Array.from({ length: 7 }, (_, i) => ({ day: dayAgo(6 - i), views: map.get(dayAgo(6 - i)) || 0 }));
  const since = new Date(`${from}T00:00:00Z`);
  const [before, followers, likes, saves, top] = await Promise.all([
    count(views().where('day', '>=', dayAgo(13)).where('day', '<', from)),
    count(db('follows').where({ followingId: req.me }).where('created_at', '>=', since)),
    count(db('likes').join('publications', 'likes.publicationId', 'publications.id').where('publications.userId', req.me)
      .whereNot('likes.userId', req.me).where('likes.created_at', '>=', since)),
    count(db('video_saves').join('publications', 'video_saves.publication_id', 'publications.id').where('publications.userId', req.me)
      .whereNot('video_saves.user_id', req.me).where('video_saves.created_at', '>=', since)).catch(() => 0),
    views().where('day', '>=', from).groupBy('publications.id').select('publications.id').count({ n: '*' }).orderBy('n', 'desc').first(),
  ]);
  let best = null;
  if (top) {
    const p = await db('publications').where({ id: top.id }).first('id', 'content', 'media', 'mediatype', 'created_at');
    best = {
      id: p.id, content: p.content, created_at: p.created_at, views: Number(top.n),
      media: pubs().parseMedia(p).slice(0, 1), likes: await count(db('likes').where({ publicationId: p.id })),
    };
  }
  res.json({ total: days.reduce((n, d) => n + d.views, 0), before, days, followers, likes, saves, best });
}));

router.get('/posts/:id/stats', route(true, async (req, res) => {
  const pub = await mine(req, res);
  if (!pub) return undefined;
  const where = { publication_id: pub.id };
  const [views, people, likes, comments, saves, shares] = await Promise.all([
    count(db('post_views').where(where)),
    db('post_views').where(where).countDistinct({ n: 'user_id' }).first().then((r) => Number(r?.n) || 0),
    count(db('likes').where({ publicationId: pub.id })),
    count(db('commentaires').where({ publicationId: pub.id })),
    count(db('video_saves').where(where)).catch(() => 0),
    count(db('retweets').where({ publicationId: pub.id })),
  ]);
  return res.json({ views, people, likes, comments, saves, shares });
}));

/* ---------- Partage de mes publications ---------- */
router.get('/prefs', route(true, async (req, res) => res.json(await sharePrefs(req.me))));
router.put('/prefs', route(true, async (req, res) => {
  const now = await sharePrefs(req.me);
  const next = {
    status: typeof req.body?.status === 'boolean' ? req.body.status : now.status,
    gallery: typeof req.body?.gallery === 'boolean' ? req.body.gallery : now.gallery,
  };
  await db('share_prefs').insert({ user_id: req.me, ...next }).onConflict('user_id').merge(next);
  res.json(next);
}));

let brand = null;
function ensureBrand() {
  if (!brand) {
    brand = cloudinary.uploader.upload(path.join(__dirname, '../assets/brand/noir.png'), { public_id: BLACK, overwrite: true })
      .catch((e) => { brand = null; throw e; });
  }
  return brand;
}

// La signature en poussière est dessinée une seule fois, puis gardée sur
// Cloudinary. Un dessin à la fois : le serveur est petit.
let drawing = Promise.resolve();
async function ensureSign(plan, isVideo) {
  const kind = isVideo ? 'video' : 'image';
  const known = await fetch(`https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/${kind}/upload/${plan.sign}.${isVideo ? 'mov' : 'png'}`, { method: 'HEAD' }).catch(() => null);
  if (known?.ok) return;
  const turn = drawing.then(async () => {
    const file = await (isVideo ? videoSign(plan) : imageSign(plan));
    await new Promise((resolve, reject) => {
      cloudinary.uploader.upload_stream(
        { public_id: plan.sign, resource_type: kind, overwrite: true, invalidate: true },
        (error, result) => (error ? reject(error) : resolve(result))
      ).end(file);
    });
  });
  drawing = turn.catch(() => undefined);
  await turn;
}

function cloudinaryId(url) {
  const m = String(url || '').match(/^https:\/\/res\.cloudinary\.com\/([^/]+)\/(image|video)\/upload\/(.+)$/);
  if (!m || (process.env.CLOUDINARY_CLOUD_NAME && m[1] !== process.env.CLOUDINARY_CLOUD_NAME)) return null;
  const rest = m[3].split('?')[0].replace(/^(?:.*\/)?v\d+\//, '');
  return { type: m[2], id: decodeURIComponent(rest.replace(/\.[a-z0-9]+$/i, '')) };
}

const jobs = new Map(); // clé → { url, kind, seconds, at, ready }
async function brandedMedia(pub, author, index, start, length) {
  const list = shareable(pub).filter((m) => cloudinaryId(m.url));
  const item = list[Math.min(Math.max(0, index), Math.max(0, list.length - 1))];
  const asset = item && cloudinaryId(item.url);
  if (!asset) return { error: 'Ce média ne peut pas être partagé en statut.' };
  const key = [asset.type, asset.id, author.username, start, length].join('|');
  let job = jobs.get(key);
  if (!job) {
    job = { kind: asset.type, seconds: 0, at: Date.now(), ready: false, url: null };
    if (jobs.size > 300) jobs.delete(jobs.keys().next().value);
    jobs.set(key, job);
    const isVideo = asset.type === 'video';
    job.work = (async () => {
      const opts = { type: 'upload', resource_type: asset.type };
      // Le vrai format du fichier (largeur, hauteur, durée)
      const [info] = await Promise.all([cloudinary.uploader.explicit(asset.id, opts), isVideo ? ensureBrand() : null]);
      const base = { width: info.width, height: info.height, name: author.username };
      const plan = isVideo ? videoPlan({ ...base, duration: info.duration || item.duration, start, length }) : imagePlan(base);
      await ensureSign(plan, isVideo);
      const out = await cloudinary.uploader.explicit(asset.id, {
        ...opts, eager: [{ raw_transformation: plan.raw, format: isVideo ? 'mp4' : 'jpg' }], ...(isVideo ? { eager_async: true } : {}),
      });
      job.seconds = plan.seconds || 0;
      job.url = out.eager?.[0]?.secure_url;
      if (!job.url) throw new Error('aucune adresse');
      if (!isVideo) job.ready = true;
    })().catch((e) => { console.error('[STATUT]', e.message || e); job.failed = true; });
    // une photo est prête tout de suite : on évite un aller-retour
    await Promise.race([job.work, new Promise((resolve) => { setTimeout(resolve, 6000); })]);
  }
  if (!job.ready && !job.failed && job.url) {
    const r = await fetch(job.url, { method: 'HEAD' }).catch(() => null);
    if (r?.ok) job.ready = true;
    else job.why = `${r?.status || ''} ${r?.headers?.get('x-cld-error') || ''}`;
  }
  if (job.failed || (!job.ready && Date.now() - job.at > 6 * 60 * 1000)) {
    console.warn('[STATUT] abandon', job.why || '');
    jobs.delete(key);
    return { error: 'La préparation a échoué. Réessaie.' };
  }
  return job;
}

// Pourquoi ce partage serait refusé (null = permis)
async function shareRefusal(pub, viewer, target) {
  const author = Number(pub.userId);
  if (author === viewer) return null;
  if ((await archivedIds()).includes(Number(pub.id))) return 'Publication introuvable.';
  const prefs = await sharePrefs(author);
  if (pub.allow_download === false || !prefs[target]) return 'Le créateur ne permet pas ce partage.';
  if (await require('./premium').isPremium(author)) return 'Les contenus Premium ne peuvent pas sortir d’ONVM.';
  return null;
}
const shareable = (pub) => pubs().parseMedia(pub).filter((m) => m?.url && !/audio/i.test(m.kind || ''));

// Ce que la feuille de partage peut proposer
router.get('/share-info/:id', route(true, async (req, res) => {
  const pub = await db('publications').where({ id: Number(req.params.id) || 0 }).first();
  if (!pub) return res.status(404).json({ error: 'Publication introuvable.' });
  const [status, gallery] = [await shareRefusal(pub, req.me, 'status'), await shareRefusal(pub, req.me, 'gallery')];
  const user = await db('users').where({ id: pub.userId }).first('username');
  const media = status && gallery ? [] : shareable(pub).filter((m) => cloudinaryId(m.url))
    .map((m) => ({ url: m.url, mp4Url: m.mp4Url || null, kind: cloudinaryId(m.url).type }));
  // Story ONVM : la publication reste dans l'appli, avec le nom de son auteur.
  // Pas les contenus Premium ni les publications archivées des autres.
  const mine = Number(pub.userId) === req.me;
  const hidden = !mine && ((await archivedIds()).includes(Number(pub.id)) || (await require('./premium').isPremium(Number(pub.userId))));
  const story = hidden ? null : {
    media: shareable(pub).filter((m) => cloudinaryId(m.url))
      .map((m) => ({ url: m.mp4Url || m.url, thumb: m.url, kind: cloudinaryId(m.url).type })).slice(0, 10),
    text: String(pub.content || '').replace(/<[^>]*>/g, ' ').trim().slice(0, 280),
    mine,
  };
  return res.json({ status: !status, gallery: !gallery, media, story, username: user?.username || 'ONVM' });
}));

// Prépare le fichier signé ONVM. L'appli rappelle cette route jusqu'à « ready ».
router.post('/status/:id', route(true, async (req, res) => {
  const pub = await db('publications').where({ id: Number(req.params.id) || 0 }).first();
  if (!pub) return res.status(404).json({ error: 'Publication introuvable.' });
  const refusal = await shareRefusal(pub, req.me, req.body?.target === 'gallery' ? 'gallery' : 'status');
  if (refusal) return res.status(403).json({ error: refusal, blocked: true });
  const start = Math.max(0, Math.round((Number(req.body?.start) || 0) * 10) / 10);
  const length = Math.max(0, Math.round((Number(req.body?.length) || 0) * 10) / 10);
  const user = await db('users').where({ id: pub.userId }).first('username');
  const job = await brandedMedia(pub, { username: user?.username }, Number(req.body?.index) || 0, start, length);
  if (job.error) return res.status(409).json({ error: job.error });
  return res.json({ ready: job.ready, url: job.ready ? job.url : null, kind: job.kind, seconds: job.seconds });
}));

module.exports = router;
module.exports.removeFromCollections = removeFromCollections;
module.exports.brandedMedia = brandedMedia;
