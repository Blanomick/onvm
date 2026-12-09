// ONVM — résumé du matin : une seule notification qui raconte la veille
// (j'aime, commentaires, abonnés, vues de story, ce qui bouge dans ta commune)
// au lieu de vingt notifications séparées.
const db = require('./db');

const HOUR_UTC = Number(process.env.DIGEST_HOUR_UTC || 8); // 8 h à Abidjan
let running = false;

const dayKey = (d = new Date()) => Number(`${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`);
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

async function countBy(query) {
  const rows = await query.catch(() => []);
  return new Map(rows.map((r) => [Number(r.uid), Number(r.n)]));
}

async function runDigest() {
  if (running) return;
  const now = new Date();
  if (now.getUTCHours() < HOUR_UTC) return;
  running = true;
  try {
    const key = dayKey(now);
    const users = await db('users as u')
      .whereExists(db('push_subscriptions as s').whereRaw('s.user_id = u.id'))
      .whereNotExists(
        db('notifications as n').whereRaw('n.user_id = u.id').where({ 'n.type': 'digest', 'n.entity_id': key })
      )
      .select('u.id', 'u.commune')
      .limit(500)
      .catch(() => []);
    if (!users.length) return;
    const ids = users.map((u) => Number(u.id));
    const since = db.raw("NOW() - INTERVAL '24 hours'");

    const [likes, comments, follows, views] = await Promise.all([
      countBy(db('notifications').whereIn('user_id', ids).where('created_at', '>', since)
        .whereIn('type', ['like_publication', 'like_comment', 'react_comment', 'like_story'])
        .groupBy('user_id').select('user_id as uid').count('* as n')),
      countBy(db('notifications').whereIn('user_id', ids).where('created_at', '>', since)
        .whereIn('type', ['comment_publication', 'reply_comment', 'comment_story', 'mention'])
        .groupBy('user_id').select('user_id as uid').count('* as n')),
      countBy(db('notifications').whereIn('user_id', ids).where('created_at', '>', since)
        .where('type', 'follow').groupBy('user_id').select('user_id as uid').count('* as n')),
      countBy(db('story_views as v').join('stories as s', 's.id', 'v.story_id')
        .whereIn('s.userId', ids).where('v.created_at', '>', since)
        .groupBy('s.userId').select('s.userId as uid').count('* as n')),
    ]);

    // Ce qui bouge dans chaque commune
    const communes = [...new Set(users.map((u) => u.commune).filter(Boolean))];
    const near = new Map();
    if (communes.length) {
      const rows = await db('publications as p').join('users as a', 'a.id', 'p.userId')
        .whereIn('a.commune', communes).where('p.created_at', '>', since)
        .groupBy('a.commune').select('a.commune').count('* as n').countDistinct('a.id as people')
        .catch(() => []);
      rows.forEach((r) => near.set(r.commune, { n: Number(r.n), people: Number(r.people) }));
    }

    for (const u of users) {
      const id = Number(u.id);
      const parts = [];
      const v = views.get(id) || 0;
      const l = likes.get(id) || 0;
      const c = comments.get(id) || 0;
      const f = follows.get(id) || 0;
      if (v) parts.push(`ta story a fait ${plural(v, 'vue', 'vues')} 👀`);
      if (l) parts.push(`${plural(l, 'j’aime', 'j’aime')} ❤️`);
      if (c) parts.push(`${plural(c, 'commentaire', 'commentaires')} 💬`);
      if (f) parts.push(`${plural(f, 'nouvel abonné', 'nouveaux abonnés')} 🙌`);
      const zone = u.commune && near.get(u.commune);
      let tail = '';
      if (zone && zone.people > 1) tail = `${plural(zone.people, 'personne a', 'personnes ont')} posté près de toi à ${u.commune} 📍`;
      if (!parts.length && !tail) continue;
      const text = parts.length
        ? `Hier : ${parts.join(', ')}${tail ? `. Et ${tail}` : ''}`
        : `${tail.charAt(0).toUpperCase()}${tail.slice(1)}. Viens voir !`;
      await db('notifications').insert({
        user_id: id,
        actor_id: id,
        type: 'digest',
        entity_type: 'digest',
        entity_id: key,
        metadata: { title: '✨ Ton résumé du matin', text, views: v, likes: l, comments: c, follows: f, commune: u.commune || null, near: zone || null },
      }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore().catch(() => {});
    }
  } catch (error) {
    console.warn('[RÉSUMÉ]', error.message);
  } finally {
    running = false;
  }
}

function startDigest() {
  setTimeout(runDigest, 60 * 1000);
  setInterval(runDigest, 10 * 60 * 1000);
}

module.exports = { startDigest, runDigest };
