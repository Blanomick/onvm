// ONVM — « Voir la traduction » sur les publications, commentaires et messages.
// Fournisseur : DeepL (DEEPL_API_KEY) ou Google Cloud (GOOGLE_TRANSLATE_KEY)
// s'ils sont configurés, sinon MyMemory (gratuit, sans clé ; TRANSLATE_EMAIL
// augmente le quota quotidien). Chaque traduction est gardée en base.
const express = require('express');
const crypto = require('crypto');
const db = require('../db');

const router = express.Router();
const TARGETS = { fr: 'fr', en: 'en', zh: 'zh-CN', ru: 'ru' };

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      if (!(await db.schema.hasTable('translations'))) {
        await db.schema.createTable('translations', (t) => {
          t.string('hash', 64).notNullable();
          t.string('target', 8).notNullable();
          t.string('source', 8).nullable();
          t.text('text').notNullable();
          t.timestamp('created_at').defaultTo(db.fn.now());
          t.primary(['hash', 'target']);
        });
      }
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

// Détection simple de la langue (suffisante pour choisir la paire)
function detect(text) {
  const t = String(text);
  if (/[一-鿿]/.test(t)) return 'zh';
  if (/[Ѐ-ӿ]/.test(t)) return 'ru';
  const words = t.toLowerCase().match(/[a-zàâçéèêëîïôûùüÿœ']+/g) || [];
  const fr = ['le', 'la', 'les', 'des', 'est', 'et', 'je', 'tu', 'pas', 'une', 'un', 'pour', 'avec', 'que', 'qui', 'dans', 'sur', 'mon', 'ma', 'on', 'ça', 'c\'est', 'vous', 'nous', 'trop', 'bien', 'merci', 'bonjour', 'salut'];
  const en = ['the', 'and', 'is', 'are', 'you', 'my', 'with', 'for', 'this', 'that', 'it', 'to', 'of', 'in', 'on', 'i', 'we', 'so', 'love', 'what', 'have', 'be', 'not', 'your', 'son', 'me'];
  let f = 0;
  let e = 0;
  for (const w of words) {
    if (fr.includes(w)) f += 1;
    if (en.includes(w)) e += 1;
    if (/[àâçéèêëîïôûùœ]/.test(w)) f += 1;
  }
  if (!words.length) return null;
  return f >= e ? 'fr' : 'en';
}

async function deepl(text, target) {
  const host = process.env.DEEPL_API_KEY.endsWith(':fx') ? 'api-free.deepl.com' : 'api.deepl.com';
  const r = await fetch(`https://${host}/v2/translate`, {
    method: 'POST',
    headers: { Authorization: `DeepL-Auth-Key ${process.env.DEEPL_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: [text], target_lang: target === 'zh-CN' ? 'ZH' : target === 'en' ? 'EN-US' : target.toUpperCase() }),
  });
  const data = await r.json();
  const t = data?.translations?.[0];
  if (!t?.text) throw new Error('DeepL');
  return { text: t.text, source: String(t.detected_source_language || '').toLowerCase() };
}

async function google(text, target) {
  const r = await fetch(`https://translation.googleapis.com/language/translate/v2?key=${process.env.GOOGLE_TRANSLATE_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: text, target, format: 'text' }),
  });
  const data = await r.json();
  const t = data?.data?.translations?.[0];
  if (!t?.translatedText) throw new Error('Google');
  return { text: t.translatedText, source: t.detectedSourceLanguage };
}

async function mymemory(text, target, source) {
  const pair = `${source === 'zh' ? 'zh-CN' : source}|${target}`;
  const email = process.env.TRANSLATE_EMAIL ? `&de=${encodeURIComponent(process.env.TRANSLATE_EMAIL)}` : '';
  const r = await fetch(`https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(pair)}${email}`);
  const data = await r.json();
  const out = data?.responseData?.translatedText;
  if (!out || Number(data?.responseStatus) >= 400 || /MYMEMORY WARNING|QUERY LENGTH LIMIT/i.test(out)) {
    throw new Error(out || 'MyMemory');
  }
  return { text: out, source };
}

// MyMemory limite chaque requête à ~500 caractères : on découpe par phrases
async function mymemoryLong(text, target, source) {
  const chunks = [];
  let current = '';
  for (const part of String(text).split(/(?<=[.!?…\n])\s+/)) {
    if ((current + ' ' + part).length > 450 && current) {
      chunks.push(current);
      current = part;
    } else current = current ? `${current} ${part}` : part;
  }
  if (current) chunks.push(current);
  const out = [];
  for (const chunk of chunks.slice(0, 10)) out.push((await mymemory(chunk, target, source)).text);
  return { text: out.join(' '), source };
}

// Secours sans clé : le service public de Google Traduction (détection automatique)
async function googleFree(text, target) {
  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(target)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`Google ${r.status}`);
  const data = await r.json();
  const out = (data?.[0] || []).map((part) => part?.[0] || '').join('');
  if (!out) throw new Error('Google vide');
  return { text: out, source: data?.[2] || null };
}

const usage = new Map();

router.post('/', async (req, res) => {
  const text = String(req.body?.text || '').trim().slice(0, 4000);
  const target = TARGETS[String(req.body?.to || '').toLowerCase()];
  if (!text || !target) return res.status(400).json({ error: 'Texte ou langue manquant.' });

  // Petite limite par adresse pour protéger le quota gratuit
  const key = req.ip || 'x';
  const now = Date.now();
  const u = usage.get(key) || { at: now, n: 0 };
  if (now - u.at > 3600000) Object.assign(u, { at: now, n: 0 });
  u.n += 1;
  usage.set(key, u);
  if (u.n > 300) return res.status(429).json({ error: 'Trop de traductions, réessaie plus tard.' });

  const short = target.slice(0, 2);
  const guess = detect(text);
  if (guess === short) return res.json({ text, source: guess, same: true });

  const hash = crypto.createHash('sha256').update(text).digest('hex');
  try {
    await ensure().catch(() => undefined);
    const cached = await db('translations').where({ hash, target }).first().catch(() => null);
    if (cached) return res.json({ text: cached.text, source: cached.source, cached: true });

    // On essaie chaque service jusqu'à ce qu'un réponde
    const providers = [];
    if (process.env.DEEPL_API_KEY) providers.push(() => deepl(text, target));
    if (process.env.GOOGLE_TRANSLATE_KEY) providers.push(() => google(text, target));
    providers.push(() => mymemoryLong(text, target, guess || 'en'));
    providers.push(() => googleFree(text, target));
    let result = null;
    const errors = [];
    for (const provider of providers) {
      try {
        result = await provider();
        if (result?.text) break;
      } catch (error) {
        errors.push(error.message);
      }
    }
    if (!result?.text) throw new Error(errors.join(' | ') || 'aucun service');

    if (result.source && result.source.slice(0, 2) === short) return res.json({ text, source: short, same: true });
    await db('translations')
      .insert({ hash, target, source: (result.source || guess || '').slice(0, 8), text: result.text })
      .onConflict(['hash', 'target'])
      .ignore()
      .catch(() => undefined);
    return res.json({ text: result.text, source: result.source || guess });
  } catch (error) {
    console.error('[TRADUCTION]', error.message);
    return res.status(502).json({ error: 'Traduction indisponible pour le moment.', detail: String(error.message).slice(0, 300) });
  }
});

module.exports = router;
