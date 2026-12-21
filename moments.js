// backend/moments.js — Le moment du jour ONVM
//
// Chaque jour, à une heure surprise (entre 10 h et 20 h, heure d'Abidjan / UTC),
// tout le monde reçoit le même défi et a 10 minutes pour poster « à l'heure ».
// On peut encore poster après (marqué « en retard »), et on ne voit les
// moments des autres qu'après avoir posté le sien.
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const ON_TIME_MINUTES = 10;
const WINDOW_START_HOUR = 10; // UTC
const WINDOW_END_HOUR = 20; // UTC
const REACTIONS = ['wow', 'miam', 'haha', 'top', 'love'];

const PROMPTS = [
  'Ce que tu manges, maintenant',
  'Ta vue, là, tout de suite',
  'Avec qui es-tu en ce moment ?',
  'Tes chaussures du jour',
  'Le ciel au-dessus de toi',
  'Ce que tu écoutes ou regardes',
  'Ton bureau ou ton coin de travail',
  'Un détail que personne ne remarque',
  'Ta boisson du moment',
  'Le dernier truc qui t’a fait sourire',
  'Ta rue, maintenant',
  'Ce que tu tiens dans la main',
  'Ton look du jour',
  'Un objet que tu adores',
  'La personne à côté de toi',
  'Ton trajet du jour',
  'Ce qui t’occupe en ce moment',
  'Un selfie sans retouche',
  'Ta couleur préférée autour de toi',
  'Ton endroit préféré du quartier',
  'Ce que tu prépares',
  'Ton animal ou un animal croisé',
  'Une photo qui résume ta journée',
  'Ton écran d’accueil',
  'Quelque chose de vert',
  'Ta pause du moment',
  'Le meilleur plat de ta semaine',
  'Ce que tu vois par la fenêtre',
  'Ton geste du jour',
  'Un sourire, maintenant',
];

function today(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function seeded(day, salt) {
  const secret = process.env.JWT_SECRET || 'onvm-moment';
  return crypto.createHmac('sha256', secret).update(`${day}:${salt}`).digest().readUInt32BE(0);
}

// Heure surprise du jour : imprévisible mais stable pour la journée
function plannedStart(day) {
  const span = (WINDOW_END_HOUR - WINDOW_START_HOUR) * 60;
  const minutes = WINDOW_START_HOUR * 60 + (seeded(day, 'start') % span);
  return new Date(`${day}T00:00:00Z`).getTime() + minutes * 60000;
}

function plannedPrompt(day) {
  return PROMPTS[seeded(day, 'prompt') % PROMPTS.length];
}

module.exports = function installMoments(app, db, push) {
  const router = express.Router();
  let ready = null;

  function ensureTables() {
    if (!ready) {
      ready = (async () => {
        if (!(await db.schema.hasTable('moments'))) {
          await db.schema.createTable('moments', (t) => {
            t.increments('id').primary();
            t.string('day', 10).notNullable().unique();
            t.string('prompt', 200).notNullable();
            t.timestamp('starts_at').notNullable();
            t.boolean('notified').notNullable().defaultTo(false);
            t.timestamp('created_at').defaultTo(db.fn.now());
          });
        }
        if (!(await db.schema.hasTable('moment_posts'))) {
          await db.schema.createTable('moment_posts', (t) => {
            t.increments('id').primary();
            t.integer('moment_id').notNullable().index();
            t.integer('user_id').notNullable().index();
            t.text('media_url').notNullable();
            t.string('media_kind', 10).notNullable().defaultTo('image');
            t.string('caption', 200);
            t.boolean('late').notNullable().defaultTo(false);
            t.integer('late_minutes').notNullable().defaultTo(0);
            t.timestamp('created_at').defaultTo(db.fn.now());
            t.unique(['moment_id', 'user_id']);
          });
        }
        for (const [column, add] of [
          ['music', (t) => t.jsonb('music').nullable()],
          ['source', (t) => t.string('source', 16).nullable()],
          ['mute_video', (t) => t.boolean('mute_video').notNullable().defaultTo(false)],
        ]) {
          if (!(await db.schema.hasColumn('moment_posts', column))) {
            await db.schema.alterTable('moment_posts', add);
          }
        }
        if (!(await db.schema.hasTable('moment_sounds'))) {
          await db.schema.createTable('moment_sounds', (t) => {
            t.increments('id').primary();
            t.integer('user_id').notNullable().index();
            t.string('title', 120).notNullable();
            t.text('url').notNullable();
            t.integer('uses').notNullable().defaultTo(0);
            t.timestamp('created_at').defaultTo(db.fn.now());
          });
        }
        if (!(await db.schema.hasTable('moment_reactions'))) {
          await db.schema.createTable('moment_reactions', (t) => {
            t.increments('id').primary();
            t.integer('post_id').notNullable().index();
            t.integer('user_id').notNullable();
            t.string('kind', 10).notNullable();
            t.timestamp('created_at').defaultTo(db.fn.now());
            t.unique(['post_id', 'user_id']);
          });
        }
      })().catch((error) => {
        ready = null;
        throw error;
      });
    }
    return ready;
  }

  async function momentFor(day) {
    await ensureTables();
    let moment = await db('moments').where({ day }).first();
    if (!moment) {
      await db('moments')
        .insert({ day, prompt: plannedPrompt(day), starts_at: new Date(plannedStart(day)) })
        .onConflict('day')
        .ignore();
      moment = await db('moments').where({ day }).first();
    }
    return moment;
  }

  function userIdFromToken(req) {
    const token = String(req.header('Authorization') || '').replace(/^Bearer\s+/i, '');
    if (!token || !process.env.JWT_SECRET) return null;
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      return decoded?.id ? Number(decoded.id) : null;
    } catch {
      return null;
    }
  }

  function requireUser(req, res, next) {
    const id = userIdFromToken(req);
    if (!id) return res.status(401).json({ error: 'Reconnecte-toi.' });
    req.userId = id;
    next();
  }

  function isCloudinaryUrl(value) {
    try {
      const url = new URL(String(value));
      const cloud = process.env.CLOUDINARY_CLOUD_NAME;
      return (
        url.protocol === 'https:' &&
        url.hostname === 'res.cloudinary.com' &&
        (!cloud || url.pathname.startsWith(`/${cloud}/`))
      );
    } catch {
      return false;
    }
  }

  // Série : jours d'affilée avec un moment posté (aujourd'hui ou hier compris)
  async function streakOf(userId) {
    const days = await db('moment_posts')
      .join('moments', 'moments.id', 'moment_posts.moment_id')
      .where('moment_posts.user_id', userId)
      .orderBy('moments.day', 'desc')
      .limit(400)
      .pluck('moments.day');
    if (!days.length) return 0;
    const set = new Set(days);
    let cursor = new Date();
    if (!set.has(today(cursor))) cursor = new Date(cursor.getTime() - 86400000);
    let streak = 0;
    while (set.has(today(cursor))) {
      streak += 1;
      cursor = new Date(cursor.getTime() - 86400000);
    }
    return streak;
  }

  function stateOf(moment, now = Date.now()) {
    const start = new Date(moment.starts_at).getTime();
    if (now < start) return 'waiting';
    if (now < start + ON_TIME_MINUTES * 60000) return 'open';
    return 'late';
  }

  // État du moment du jour
  router.get('/today', requireUser, async (req, res) => {
    try {
      const moment = await momentFor(today());
      const state = stateOf(moment);
      const start = new Date(moment.starts_at).getTime();
      const [mine, count, streak] = await Promise.all([
        db('moment_posts').where({ moment_id: moment.id, user_id: req.userId }).first(),
        db('moment_posts').where({ moment_id: moment.id }).count('* as n').first(),
        streakOf(req.userId),
      ]);
      res.json({
        day: moment.day,
        state,
        // Le défi et l'heure restent secrets jusqu'au déclenchement
        prompt: state === 'waiting' ? null : moment.prompt,
        startsAt: state === 'waiting' ? null : start,
        onTimeUntil: state === 'waiting' ? null : start + ON_TIME_MINUTES * 60000,
        posted: Boolean(mine),
        myPost: mine || null,
        count: Number(count?.n || 0),
        streak,
      });
    } catch (error) {
      console.error('[MOMENTS] today :', error.message);
      res.status(500).json({ error: 'Moment indisponible.' });
    }
  });

  // Poster son moment
  router.post('/today/post', requireUser, async (req, res) => {
    const { mediaUrl, mediaKind, caption } = req.body || {};
    if (!isCloudinaryUrl(mediaUrl)) return res.status(400).json({ error: 'Photo invalide.' });
    const music = cleanMusic(req.body?.music);
    const source = ['camera', 'gallery', 'share'].includes(req.body?.source) ? req.body.source : 'camera';
    try {
      const moment = await momentFor(today());
      const state = stateOf(moment);
      if (state === 'waiting') return res.status(409).json({ error: 'Le moment n’a pas encore commencé.' });
      const lateMinutes = Math.max(
        0,
        Math.round((Date.now() - new Date(moment.starts_at).getTime()) / 60000) - ON_TIME_MINUTES
      );
      const [post] = await db('moment_posts')
        .insert({
          moment_id: moment.id,
          user_id: req.userId,
          media_url: mediaUrl,
          media_kind: mediaKind === 'video' ? 'video' : 'image',
          caption: String(caption || '').trim().slice(0, 200) || null,
          late: state === 'late',
          late_minutes: state === 'late' ? lateMinutes : 0,
          music: music ? JSON.stringify(music) : null,
          source,
          mute_video: Boolean(req.body?.muteVideo),
        })
        .onConflict(['moment_id', 'user_id'])
        .ignore()
        .returning('*');
      if (!post) return res.status(409).json({ error: 'Tu as déjà posté ton moment aujourd’hui.' });
      require('./routes/notifPlus').notifyFollowers(req.userId, 'friend_moment', 'moment', post.id).catch(() => undefined);
      if (music?.source === 'onvm' && music.id) {
        db('moment_sounds').where({ id: music.id }).increment('uses', 1).catch(() => undefined);
      }
      res.status(201).json({ post, streak: await streakOf(req.userId) });
    } catch (error) {
      console.error('[MOMENTS] post :', error.message);
      res.status(500).json({ error: 'Envoi impossible.' });
    }
  });

  // Bulles du moment (en haut d'Autour) : qui de mes cercles a posté aujourd'hui.
  // Avant d'avoir posté : seulement les noms et photos de profil (verrouillé).
  router.get('/today/bubbles', requireUser, async (req, res) => {
    try {
      const moment = await momentFor(today());
      const state = stateOf(moment);
      const start = new Date(moment.starts_at).getTime();
      const following = await db('follows').where({ followerId: req.userId }).pluck('followingId');
      const ids = [...new Set([...following.map(Number), req.userId])];
      const [posts, mine, streak, count] = await Promise.all([
        state === 'waiting'
          ? []
          : db('moment_posts')
              .select('moment_posts.id', 'moment_posts.user_id', 'moment_posts.created_at', 'users.username', 'users.profilePicture')
              .join('users', 'users.id', 'moment_posts.user_id')
              .where('moment_posts.moment_id', moment.id)
              .whereIn('moment_posts.user_id', ids)
              .orderBy('moment_posts.created_at', 'desc')
              .limit(60),
        db('moment_posts').where({ moment_id: moment.id, user_id: req.userId }).first(),
        streakOf(req.userId),
        db('moment_posts').where({ moment_id: moment.id }).count('* as n').first(),
      ]);
      res.json({
        state,
        prompt: state === 'waiting' ? null : moment.prompt,
        startsAt: state === 'waiting' ? null : start,
        onTimeUntil: state === 'waiting' ? null : start + ON_TIME_MINUTES * 60000,
        posted: Boolean(mine),
        streak,
        count: Number(count?.n || 0),
        people: posts
          .filter((p) => p.user_id !== req.userId)
          .map((p) => ({ postId: p.id, userId: p.user_id, username: p.username, profilePicture: p.profilePicture })),
      });
    } catch (error) {
      console.error('[MOMENTS] bulles :', error.message);
      res.status(500).json({ error: 'Moments indisponibles.' });
    }
  });

  // Ta semaine en moments : les 7 derniers jours (récap du dimanche)
  router.get('/week', requireUser, async (req, res) => {
    try {
      await ensureTables();
      const days = [];
      for (let i = 6; i >= 0; i -= 1) days.push(today(new Date(Date.now() - i * 86400000)));
      const posts = await db('moment_posts')
        .join('moments', 'moments.id', 'moment_posts.moment_id')
        .where('moment_posts.user_id', req.userId)
        .whereIn('moments.day', days)
        .select('moment_posts.*', 'moments.day', 'moments.prompt')
        .orderBy('moments.day', 'asc');
      const reactions = posts.length
        ? await db('moment_reactions').whereIn('post_id', posts.map((p) => p.id)).select('kind')
        : [];
      const tally = {};
      reactions.forEach((r) => {
        tally[r.kind] = (tally[r.kind] || 0) + 1;
      });
      const top = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
      const withMusic = [...posts].reverse().find((p) => p.music);
      res.json({
        from: days[0],
        to: days[6],
        total: posts.length,
        onTime: posts.filter((p) => !p.late).length,
        reactions: reactions.length,
        topReaction: top,
        streak: await streakOf(req.userId),
        music: withMusic ? withMusic.music : null,
        moments: posts.map((p) => ({
          id: p.id,
          day: p.day,
          prompt: p.prompt,
          mediaUrl: p.media_url,
          mediaKind: p.media_kind,
          late: Boolean(p.late),
        })),
      });
    } catch (error) {
      console.error('[MOMENTS] semaine :', error.message);
      res.status(500).json({ error: 'Récap indisponible.' });
    }
  });

  // Les moments des autres (seulement après avoir posté le sien)
  //   ?scope=circles (personnes suivies) | nearby (même commune) | world
  router.get('/today/feed', requireUser, async (req, res) => {
    const scope = ['circles', 'nearby', 'world'].includes(req.query.scope) ? req.query.scope : 'circles';
    try {
      const moment = await momentFor(today());
      const mine = await db('moment_posts').where({ moment_id: moment.id, user_id: req.userId }).first();
      if (!mine) {
        const count = await db('moment_posts').where({ moment_id: moment.id }).count('* as n').first();
        return res.status(403).json({ locked: true, count: Number(count?.n || 0) });
      }

      const query = db('moment_posts')
        .select(
          'moment_posts.*',
          'users.username',
          'users.profilePicture'
        )
        .join('users', 'users.id', 'moment_posts.user_id')
        .where('moment_posts.moment_id', moment.id)
        .orderBy('moment_posts.created_at', 'asc')
        .limit(200);

      if (scope === 'circles') {
        const following = await db('follows').where({ followerId: req.userId }).pluck('followingId');
        query.whereIn('moment_posts.user_id', [...following.map(Number), req.userId]);
      } else if (scope === 'nearby') {
        const me = await db('users').select('commune').where({ id: req.userId }).first().catch(() => null);
        if (me?.commune) query.where('users.commune', me.commune);
      }

      const posts = await query;
      const ids = posts.map((post) => post.id);
      const [counts, myReactions] = ids.length
        ? await Promise.all([
            db('moment_reactions').select('post_id', 'kind').count('* as n').whereIn('post_id', ids).groupBy('post_id', 'kind'),
            db('moment_reactions').select('post_id', 'kind').whereIn('post_id', ids).where({ user_id: req.userId }),
          ])
        : [[], []];

      const byPost = new Map();
      counts.forEach((row) => {
        const current = byPost.get(row.post_id) || {};
        current[row.kind] = Number(row.n);
        byPost.set(row.post_id, current);
      });
      const mineByPost = new Map(myReactions.map((row) => [row.post_id, row.kind]));

      // Le mien en premier
      posts.sort((a, b) => (a.user_id === req.userId ? -1 : b.user_id === req.userId ? 1 : 0));

      res.json({
        scope,
        prompt: moment.prompt,
        posts: posts.map((post) => ({
          id: post.id,
          userId: post.user_id,
          username: post.username,
          profilePicture: post.profilePicture,
          mediaUrl: post.media_url,
          mediaKind: post.media_kind,
          caption: post.caption,
          late: post.late,
          lateMinutes: post.late_minutes,
          music: post.music || null,
          source: post.source || 'camera',
          muteVideo: Boolean(post.mute_video),
          createdAt: post.created_at,
          reactions: byPost.get(post.id) || {},
          myReaction: mineByPost.get(post.id) || null,
          mine: post.user_id === req.userId,
        })),
      });
    } catch (error) {
      console.error('[MOMENTS] feed :', error.message);
      res.status(500).json({ error: 'Moments indisponibles.' });
    }
  });

  // Réagir (re-toucher la même réaction l'enlève)
  router.post('/posts/:id/react', requireUser, async (req, res) => {
    const postId = Number(req.params.id);
    const kind = String(req.body?.kind || '');
    if (!postId || !REACTIONS.includes(kind)) return res.status(400).json({ error: 'Réaction invalide.' });
    try {
      await ensureTables();
      const existing = await db('moment_reactions').where({ post_id: postId, user_id: req.userId }).first();
      if (existing?.kind === kind) {
        await db('moment_reactions').where({ id: existing.id }).del();
        return res.json({ myReaction: null });
      }
      if (existing) await db('moment_reactions').where({ id: existing.id }).update({ kind });
      else await db('moment_reactions').insert({ post_id: postId, user_id: req.userId, kind });
      res.json({ myReaction: kind });
    } catch (error) {
      console.error('[MOMENTS] react :', error.message);
      res.status(500).json({ error: 'Réaction impossible.' });
    }
  });

  // Profil : série et nombre de moments (tout le monde) ;
  // les photos des moments passés seulement pour le propriétaire
  router.get('/user/:id', async (req, res) => {
    const userId = Number(req.params.id);
    if (!userId) return res.status(400).json({ error: 'Profil invalide.' });
    try {
      await ensureTables();
      const viewer = userIdFromToken(req);
      const [total, streak] = await Promise.all([
        db('moment_posts').where({ user_id: userId }).count('* as n').first(),
        streakOf(userId),
      ]);
      const result = { userId, total: Number(total?.n || 0), streak };
      if (viewer === userId) {
        result.recent = (
          await db('moment_posts')
            .join('moments', 'moments.id', 'moment_posts.moment_id')
            .select('moment_posts.id', 'moments.day', 'moments.prompt', 'moment_posts.media_url', 'moment_posts.late')
            .where('moment_posts.user_id', userId)
            .orderBy('moments.day', 'desc')
            .limit(60)
        ).map((row) => ({ id: row.id, day: row.day, prompt: row.prompt, mediaUrl: row.media_url, late: row.late }));
      }
      res.json(result);
    } catch (error) {
      console.error('[MOMENTS] profil :', error.message);
      res.status(500).json({ error: 'Indisponible.' });
    }
  });

  /* ---------- Musique des moments ----------
     Extraits de 30 s de Deezer (catalogue officiel) + sons importés par les membres. */
  function cleanMusic(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const source = raw.source === 'onvm' ? 'onvm' : raw.source === 'deezer' ? 'deezer' : null;
    if (!source) return null;
    const text = (v, n) => String(v || '').trim().slice(0, n);
    const https = (v) => (/^https:\/\//i.test(String(v || '')) ? String(v) : null);
    return {
      source,
      id: Number(raw.id) || null,
      title: text(raw.title, 120) || 'Son',
      artist: text(raw.artist, 120),
      cover: https(raw.cover),
      preview: source === 'onvm' ? https(raw.preview) : null,
      start: Math.max(0, Math.min(Number(raw.start) || 0, 600)),
      duration: Math.max(5, Math.min(Number(raw.duration) || 15, 30)),
    };
  }

  const musicCache = new Map();
  async function deezer(path) {
    const hit = musicCache.get(path);
    if (hit && hit.until > Date.now()) return hit.data;
    const response = await fetch(`https://api.deezer.com${path}`, { headers: { Accept: 'application/json' } });
    if (!response.ok) throw new Error(`Deezer ${response.status}`);
    const data = await response.json();
    if (data?.error) throw new Error(data.error.message || 'Deezer');
    musicCache.set(path, { data, until: Date.now() + 10 * 60 * 1000 });
    if (musicCache.size > 300) musicCache.delete(musicCache.keys().next().value);
    return data;
  }

  const track = (t) => ({
    source: 'deezer',
    id: t.id,
    title: t.title_short || t.title,
    artist: t.artist?.name || '',
    cover: t.album?.cover_medium || t.album?.cover || null,
    preview: t.preview || null,
    duration: t.duration,
  });

  router.get('/music/trending', async (req, res) => {
    try {
      // Tendances en Côte d'Ivoire et dans le monde
      const [world, africa] = await Promise.all([
        deezer('/chart/0/tracks?limit=30').catch(() => ({ data: [] })),
        deezer('/search?q=' + encodeURIComponent('afro') + '&order=RANKING&limit=20').catch(() => ({ data: [] })),
      ]);
      const seen = new Set();
      const list = [...(africa.data || []), ...(world.data || [])]
        .filter((t) => t.preview && !seen.has(t.id) && seen.add(t.id))
        .slice(0, 40)
        .map(track);
      res.json(list);
    } catch (error) {
      console.error('[MOMENTS] musique tendances :', error.message);
      res.status(502).json({ error: 'Musique indisponible pour le moment.' });
    }
  });

  router.get('/music/search', async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    if (!q) return res.json([]);
    try {
      const data = await deezer(`/search?q=${encodeURIComponent(q)}&limit=30`);
      res.json((data.data || []).filter((t) => t.preview).map(track));
    } catch (error) {
      console.error('[MOMENTS] musique recherche :', error.message);
      res.status(502).json({ error: 'Recherche indisponible.' });
    }
  });

  // Lien d'écoute frais (ceux de Deezer expirent)
  router.get('/music/track/:id', async (req, res) => {
    try {
      musicCache.delete(`/track/${Number(req.params.id)}`);
      const data = await deezer(`/track/${Number(req.params.id)}`);
      res.json(track(data));
    } catch (error) {
      res.status(404).json({ error: 'Titre introuvable.' });
    }
  });

  router.get('/music/sounds', async (req, res) => {
    try {
      await ensureTables();
      const rows = await db('moment_sounds')
        .select('moment_sounds.*', 'users.username')
        .leftJoin('users', 'users.id', 'moment_sounds.user_id')
        .orderBy([{ column: 'uses', order: 'desc' }, { column: 'created_at', order: 'desc' }])
        .limit(50);
      res.json(
        rows.map((r) => ({
          source: 'onvm',
          id: r.id,
          title: r.title,
          artist: r.username ? `Son de @${r.username}` : 'Son ONVM',
          cover: null,
          preview: r.url,
          uses: r.uses,
        }))
      );
    } catch (error) {
      res.status(500).json({ error: 'Sons indisponibles.' });
    }
  });

  router.post('/music/sounds', requireUser, async (req, res) => {
    const url = String(req.body?.url || '');
    if (!isCloudinaryUrl(url)) return res.status(400).json({ error: 'Son invalide.' });
    try {
      await ensureTables();
      const title = String(req.body?.title || 'Mon son').replace(/\.[a-z0-9]+$/i, '').trim().slice(0, 120) || 'Mon son';
      const [row] = await db('moment_sounds').insert({ user_id: req.userId, title, url }).returning('*');
      const me = await db('users').select('username').where({ id: req.userId }).first();
      res.status(201).json({
        source: 'onvm',
        id: row.id,
        title: row.title,
        artist: me?.username ? `Son de @${me.username}` : 'Son ONVM',
        cover: null,
        preview: row.url,
        uses: 0,
      });
    } catch (error) {
      console.error('[MOMENTS] son importé :', error.message);
      res.status(500).json({ error: 'Import impossible.' });
    }
  });

  app.use('/api/moments', router);

  // Déclenchement : notification à tout le monde à l'heure surprise
  async function tick() {
    try {
      const moment = await momentFor(today());
      if (moment.notified || stateOf(moment) === 'waiting') return;
      // Trop tard pour prévenir (serveur endormi longtemps) : on ne spamme pas
      const tooLate = Date.now() - new Date(moment.starts_at).getTime() > 60 * 60000;
      const updated = await db('moments').where({ id: moment.id, notified: false }).update({ notified: true });
      if (!updated || tooLate || !push?.sendToUser) return;

      const users = await db('push_subscriptions').distinct('user_id').pluck('user_id').catch(() => []);
      console.log(`[MOMENTS] C'est le moment ! « ${moment.prompt} » → ${users.length} personne(s)`);
      for (const userId of users) {
        await push
          .sendToUser(userId, {
            type: 'moment',
            title: '⚡ C’est le moment !',
            body: `${moment.prompt} — tu as 10 minutes.`,
            url: '/moment',
            tag: `moment-${moment.day}`,
            ttl: ON_TIME_MINUTES * 60,
          })
          .catch(() => undefined);
      }
    } catch (error) {
      console.warn('[MOMENTS] tick :', error.message);
    }
  }

  ensureTables().catch((error) => console.warn('[MOMENTS] Tables :', error.message));
  setInterval(tick, 30000).unref?.();
  setTimeout(tick, 5000).unref?.();
};
