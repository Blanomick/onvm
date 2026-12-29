// ✨ Signature ONVM « en poussière » pour les vidéos partagées.
// Le logo et le @nom se défont grain par grain, la traînée traverse l'image et
// se reforme à l'autre coin ; à la fin tout s'envole vers le centre et forme le
// grand logo. Le résultat est une vidéo transparente (MOV, images PNG) que
// Cloudinary pose sur la vraie vidéo. Tout est dessiné ici, sans ffmpeg.
const zlib = require('zlib');
const { promisify } = require('util');
const deflate = promisify(zlib.deflate);
const ART = require('../assets/brand/signe.json');

const FPS = 30;
const MOVE = 3.6; // durée d'un voyage de poussière, en secondes
const END = 3; // durée de l'écran de fin

const unpack = (p) => ({ w: p.w, h: p.h, a: new Uint8Array(zlib.inflateSync(Buffer.from(p.d, 'base64'))) });
const art = { lock: unpack(ART.lock), big: unpack(ART.big), tag: unpack(ART.tag) };

/* ---------- Petites images en niveaux de transparence ---------- */
function scale(src, w, h) {
  const out = { w, h, a: new Uint8Array(w * h) };
  const kx = src.w / w;
  const ky = src.h / h;
  for (let y = 0; y < h; y += 1) {
    const y0 = y * ky; const y1 = Math.min(src.h, y0 + Math.max(1, ky));
    for (let x = 0; x < w; x += 1) {
      const x0 = x * kx; const x1 = Math.min(src.w, x0 + Math.max(1, kx));
      let sum = 0; let area = 0;
      for (let sy = Math.floor(y0); sy < y1; sy += 1) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.floor(x0); sx < x1; sx += 1) {
          const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
          sum += src.a[sy * src.w + sx] * wx * wy; area += wx * wy;
        }
      }
      out.a[y * w + x] = area ? Math.round(sum / area) : 0;
    }
  }
  return out;
}
function paste(dst, src, ox, oy) {
  for (let y = 0; y < src.h; y += 1) {
    for (let x = 0; x < src.w; x += 1) {
      const X = x + ox; const Y = y + oy;
      if (X < 0 || Y < 0 || X >= dst.w || Y >= dst.h) continue;
      const i = Y * dst.w + X;
      dst.a[i] = Math.max(dst.a[i], src.a[y * src.w + x]);
    }
  }
}
const glyphs = new Map();
function textImage(text, size) {
  const chars = Array.from(text).filter((c) => ART.glyphs[c]);
  const total = chars.reduce((n, c) => n + ART.glyphs[c].a, 0) + ART.pad * 2;
  const img = { w: Math.max(1, Math.ceil(total)), h: 90, a: new Uint8Array(Math.max(1, Math.ceil(total)) * 90) };
  let x = 0;
  chars.forEach((c) => {
    if (!glyphs.has(c)) glyphs.set(c, unpack(ART.glyphs[c]));
    paste(img, glyphs.get(c), Math.round(x), 0);
    x += ART.glyphs[c].a;
  });
  const k = size / ART.em;
  return scale(img, Math.max(1, Math.round(img.w * k)), Math.max(1, Math.round(img.h * k)));
}

// Dessins à la bonne taille : signature (petite) et logo de fin (grand)
function sprites(W, H, name) {
  const k = Math.min(W, H) / 720;
  const px = (n) => Math.max(1, Math.round(n * k));
  const lock = scale(art.lock, px(126), px(126 * art.lock.h / art.lock.w));
  const label = textImage(`@${name}`, 20 * k);
  const w = Math.max(lock.w, label.w - px(4));
  const small = (right) => {
    const s = { w, h: lock.h + px(28), a: new Uint8Array(w * (lock.h + px(28))) };
    paste(s, lock, right ? w - lock.w : 0, 0);
    paste(s, label, right ? w - label.w + px(2) : -px(2), lock.h);
    return s;
  };
  const logo = scale(art.big, px(art.big.w * 0.66), px(art.big.h * 0.66));
  const who = textImage(`@${name}`, 30 * k);
  const bw = Math.max(logo.w, who.w);
  const big = { w: bw, h: logo.h + px(54), a: new Uint8Array(bw * (logo.h + px(54))) };
  paste(big, logo, Math.round((bw - logo.w) / 2), 0);
  paste(big, who, Math.round((bw - who.w) / 2), logo.h + px(8));
  const tag = scale(art.tag, px(art.tag.w * 0.78), px(art.tag.h * 0.78));
  const mx = px(26);
  const left = small(false); const right = small(true);
  return {
    k,
    A: { s: left, x: mx, y: Math.round(H * 0.13) },
    B: { s: right, x: W - w - mx, y: H - right.h - Math.round(H * 0.14) },
    E: { s: big, x: Math.round((W - big.w) / 2), y: Math.round((H - big.h) / 2 - px(30)) },
    tag: { s: tag, x: Math.round((W - tag.w) / 2), y: Math.round((H + big.h) / 2 + px(4)) },
  };
}

/* ---------- Image de travail : palette de 256 couleurs avec transparence ---------- */
// 5 teintes × 50 niveaux : blanc, gris clair, gris, noir, violet ONVM
const TINTS = [[255, 255, 255], [205, 205, 212], [130, 130, 138], [0, 0, 0], [176, 156, 255]];
const STEPS = 50;
const PALETTE = Buffer.alloc(768);
const ALPHA = Buffer.alloc(256);
TINTS.forEach((c, t) => {
  for (let a = 1; a <= STEPS; a += 1) {
    const i = t * STEPS + a;
    PALETTE.set(c, i * 3);
    ALPHA[i] = Math.round((a / STEPS) * 255);
  }
});

class Canvas {
  constructor(W, H) {
    this.W = W; this.H = H;
    this.rows = Buffer.alloc((W + 1) * H); // 1 octet de filtre + W pixels par ligne
  }
  clear() { this.rows.fill(0); }
  // lum : 0 noir … 1 blanc ; alpha : 0 … 1
  put(x, y, tint, alpha) {
    if (x < 0 || y < 0 || x >= this.W || y >= this.H) return;
    const a = Math.min(STEPS, Math.round(alpha * STEPS));
    if (a < 1) return;
    const i = y * (this.W + 1) + 1 + x;
    const old = this.rows[i];
    if (old && ((old - 1) % STEPS) + 1 > a) return; // le plus visible gagne
    this.rows[i] = tint * STEPS + a;
  }
}
// Grain posé entre les pixels : il glisse au lieu de sauter
function dot(cv, x, y, tint, alpha, size) {
  const x0 = Math.floor(x); const y0 = Math.floor(y);
  const x1 = x + size; const y1 = y + size;
  for (let Y = y0; Y < y1; Y += 1) {
    const h = Math.min(y1, Y + 1) - Math.max(y, Y);
    for (let X = x0; X < x1; X += 1) cv.put(X, Y, tint, alpha * h * (Math.min(x1, X + 1) - Math.max(x, X)));
  }
}
// Blanc (transparence w) posé sur son ombre noire (transparence s)
function shade(w, s) {
  const alpha = w + s * (1 - w);
  if (alpha <= 0) return null;
  const lum = w / alpha;
  return [lum > 0.9 ? 0 : lum > 0.65 ? 1 : lum > 0.25 ? 2 : 3, alpha];
}

/* ---------- Grains ---------- */
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const smooth = (t) => t * t * (3 - 2 * t);
const clamp01 = (t) => Math.min(1, Math.max(0, t));

function shadowOf(s, k) {
  const r = Math.max(1, Math.round(2 * k));
  const pad = r * 2;
  const w = s.w + pad * 2; const h = s.h + pad * 2;
  let a = new Float32Array(w * h);
  for (let y = 0; y < s.h; y += 1) for (let x = 0; x < s.w; x += 1) a[(y + pad + 1) * w + x + pad] = s.a[y * s.w + x] / 255;
  for (const [dx, dy] of [[1, 0], [0, 1]]) {
    const b = new Float32Array(w * h);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        let n = 0;
        for (let j = -r; j <= r; j += 1) {
          const X = x + dx * j; const Y = y + dy * j;
          if (X >= 0 && Y >= 0 && X < w && Y < h) n += a[Y * w + X];
        }
        b[y * w + x] = n / (2 * r + 1);
      }
    }
    a = b;
  }
  return { w, h, a, pad };
}
const prepared = (place, k) => {
  if (!place.shadow) place.shadow = shadowOf(place.s, k);
  return place;
};

// Dessine la partie « présente » d'un logo ; seen(u, v) dit si ce point est là
function drawLogo(cv, place, seen, strength = 1) {
  const { s, x, y, shadow: sh } = place;
  for (let v = 0; v < sh.h; v += 1) {
    for (let u = 0; u < sh.w; u += 1) {
      const su = u - sh.pad; const sv = v - sh.pad;
      const inside = su >= 0 && sv >= 0 && su < s.w && sv < s.h;
      const w = inside ? s.a[sv * s.w + su] / 255 : 0;
      const d = Math.min(0.72, sh.a[v * sh.w + u] * 1.25);
      if (w < 0.02 && d < 0.03) continue;
      const here = Number(seen(su, sv)) * strength; // 0 … 1 : le logo fond, il ne clignote pas
      if (here <= 0) continue;
      const c = shade(w * here, d * here);
      if (c) cv.put(x + su, y + sv, c[0], c[1]);
    }
  }
}

// Points d'un dessin, un grain par carré de `cell` pixels
function cells(s, cell) {
  const out = [];
  for (let y = 0; y < s.h; y += cell) {
    for (let x = 0; x < s.w; x += cell) {
      let n = 0;
      for (let j = 0; j < cell; j += 1) for (let i = 0; i < cell; i += 1) if (x + i < s.w && y + j < s.h) n += s.a[(y + j) * s.w + x + i];
      if (n / (cell * cell) > 70) out.push([x, y]);
    }
  }
  return out;
}

// Voyage d'un logo à un autre : une brume de grains fins portée par un courant
const smoother = (t) => t * t * t * (t * (t * 6 - 15) + 10);
function makeMove(from, to, k, W, seed) {
  const rand = rng(seed);
  const gauss = () => (rand() + rand() + rand() + rand() - 2) * 0.87;
  prepared(from, k); prepared(to, k);
  const a = cells(from.s, 1); const b = cells(to.s, 1);
  const n = 5200;
  const dx = to.x - from.x; const dy = to.y - from.y;
  const dir = Math.sign((to.x + to.s.w / 2) - (from.x + from.s.w / 2)) || 1;
  // le bord tourné vers l'arrivée part et arrive en premier
  const leave = (u) => 0.95 * (dir > 0 ? 1 - u / from.s.w : u / from.s.w);
  const land = (u) => 2.3 + 0.8 * (dir > 0 ? 1 - u / to.s.w : u / to.s.w);
  const jitter = (u, v) => (((Math.imul(u + 7, 374761393) ^ Math.imul(v + 3, 668265263)) >>> 8) % 1000) / 1000 * 0.2;
  const len = Math.hypot(dx, dy) || 1;
  const nx = dy / len; const ny = -dx / len;
  // la courbe passe du côté du centre, jamais hors de l'image
  const mid = (from.x + from.s.w / 2 + to.x + to.s.w / 2) / 2;
  const size = 0.2 * Math.min(W, len);
  const bend = size * (Math.abs(mid + nx * size - W / 2) <= Math.abs(mid - nx * size - W / 2) + 1 ? 1 : -1);
  const wide = Math.min(105 * k, len * 0.2);
  const grains = Array.from({ length: n }, () => {
    const p = a[Math.floor(rand() * a.length)]; const q = b[Math.floor(rand() * b.length)];
    const depth = rand(); // grains proches ou lointains : vitesses et tailles différentes
    return {
      x0: from.x + p[0], y0: from.y + p[1], x1: to.x + q[0], y1: to.y + q[1],
      t0: leave(p[0]) + jitter(p[0], p[1]) + rand() * 0.12, t1: land(q[0]) + jitter(q[0], q[1]) + rand() * 0.12,
      side: bend * (0.75 + depth * 0.5) + gauss() * wide,
      along: gauss() * 0.13 * len,
      pace: 0.82 + rand() * 0.4, wave: rand() * 0.9, sway: (10 + depth * 20) * k,
      size: Math.max(0.8, (0.9 + depth * depth * 1.0) * k), tint: rand() < 0.22 ? 4 : 0,
      glow: 0.5 + rand() * 0.5, p: rand() * 6.28,
    };
  });
  const FADE = 0.3;
  return (cv, t) => {
    const u01 = (s, u) => Math.min(s.w, Math.max(0, u));
    drawLogo(cv, from, (u, v) => 1 - smooth(clamp01((t - leave(u01(from.s, u)) - jitter(u, v)) / FADE)));
    drawLogo(cv, to, (u, v) => smooth(clamp01((t - land(u01(to.s, u)) - jitter(u, v) + FADE * 0.7) / FADE)));
    for (const g of grains) {
      if (t < g.t0 || t >= g.t1) continue;
      const raw = (t - g.t0) / (g.t1 - g.t0);
      const e = raw ** g.pace;
      const m = 0.35 * smoother(e) + 0.65 * smooth(e);
      // la brume s'ouvre dès le départ et ne se resserre qu'au dernier moment
      const open = Math.sin(Math.PI * raw) ** 0.75;
      // vague lente, commune aux grains voisins : ils ondulent ensemble
      const flow = Math.sin(m * 7 - t * 1.5 + g.wave) * g.sway * open;
      const side = g.side * open + flow;
      const along = g.along * open;
      const x = g.x0 + (g.x1 - g.x0) * m + nx * side + (dx / len) * along;
      const y = g.y0 + (g.y1 - g.y0) * m + ny * side + (dy / len) * along;
      const edge = Math.min(1, raw / 0.2, (1 - raw) / 0.2); // apparaît et se pose en douceur
      const alpha = g.glow * edge * (0.85 + 0.15 * Math.sin(t * 3 + g.p));
      dot(cv, x + 0.8, y + 0.8, 3, alpha * 0.28, g.size);
      dot(cv, x, y, g.tint, alpha, g.size);
    }
  };
}

/* ---------- PNG et MOV ---------- */
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xFFFFFFFF; for (let i = 0; i < buf.length; i += 1) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
const u32 = (...n) => { const b = Buffer.alloc(n.length * 4); n.forEach((v, i) => b.writeUInt32BE(v >>> 0, i * 4)); return b; };
const u16 = (...n) => { const b = Buffer.alloc(n.length * 2); n.forEach((v, i) => b.writeUInt16BE(v & 65535, i * 2)); return b; };
function chunk(type, data) { const body = Buffer.concat([Buffer.from(type, 'latin1'), data]); return Buffer.concat([u32(data.length), body, u32(crc32(body))]); }
async function png(cv) {
  const head = Buffer.concat([u32(cv.W, cv.H), Buffer.from([8, 3, 0, 0, 0])]);
  const data = await deflate(cv.rows, { level: 2 });
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('PLTE', PALETTE), chunk('tRNS', ALPHA), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
}
const box = (type, ...parts) => { const body = Buffer.concat(parts); return Buffer.concat([u32(body.length + 8), Buffer.from(type, 'latin1'), body]); };
const full = (type, ...parts) => box(type, u32(0), ...parts);

// samples : [{ png: Buffer, ticks }] ; une même image peut servir plusieurs fois
function mov(samples, W, H) {
  const ftyp = box('ftyp', Buffer.from('qt  ', 'latin1'), u32(0x200), Buffer.from('qt  ', 'latin1'));
  const place = new Map(); const blobs = []; let at = ftyp.length + 8;
  samples.forEach((s) => { if (!place.has(s.png)) { place.set(s.png, at); blobs.push(s.png); at += s.png.length; } });
  const mdat = box('mdat', ...blobs);
  const total = samples.reduce((n, s) => n + s.ticks, 0);
  const matrix = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
  const entry = box('png ', Buffer.alloc(6), u16(1), Buffer.alloc(16), u16(W, H), u32(0x480000, 0x480000, 0), u16(1), Buffer.alloc(32), u16(32, 65535));
  const stbl = box('stbl',
    full('stsd', u32(1), entry),
    full('stts', u32(samples.length), ...samples.map((s) => u32(1, s.ticks))),
    full('stsc', u32(1, 1, 1, 1)),
    full('stsz', u32(0, samples.length), u32(...samples.map((s) => s.png.length))),
    full('stco', u32(samples.length), u32(...samples.map((s) => place.get(s.png)))));
  const hdlr = (a, b) => full('hdlr', Buffer.from(a + b, 'latin1'), Buffer.alloc(12), Buffer.from([0]));
  const minf = box('minf', box('vmhd', u32(1), Buffer.alloc(8)), hdlr('dhlr', 'url '), box('dinf', full('dref', u32(1), box('url ', u32(1)))), stbl);
  const mdia = box('mdia', full('mdhd', u32(0, 0, FPS, total), u16(0, 0)), hdlr('mhlr', 'vide'), minf);
  const tkhd = box('tkhd', u32(15, 0, 0, 1, 0, total, 0, 0, 0, 0), matrix, u32(W << 16, H << 16));
  const mvhd = full('mvhd', u32(0, 0, FPS, total, 0x10000), u16(0x100, 0), u32(0, 0), matrix, Buffer.alloc(24), u32(2));
  return Buffer.concat([ftyp, mdat, box('moov', mvhd, box('trak', tkhd, mdia))]);
}

// Moments des voyages : le logo reste environ 5 s, puis repart
function plan(seconds) {
  const moves = Math.max(0, Math.min(10, Math.floor((seconds - 1.5) / 8)));
  const rest = (seconds - moves * MOVE) / (moves + 1);
  return { moves, rest };
}

const breathe = () => new Promise((resolve) => { setImmediate(resolve); });

async function videoSign({ W, H, seconds, name }) {
  const sp = sprites(W, H, name);
  const cv = new Canvas(W, H);
  const still = async (place) => {
    cv.clear(); drawLogo(cv, prepared(place, sp.k), () => true);
    return png(cv);
  };
  const film = async (draw, duration) => {
    const out = [];
    for (let f = 0; f < Math.round(duration * FPS); f += 1) {
      cv.clear(); draw(cv, f / FPS);
      // eslint-disable-next-line no-await-in-loop
      out.push(await png(cv));
      // eslint-disable-next-line no-await-in-loop
      await breathe(); // le serveur continue de répondre aux autres
    }
    return out;
  };
  const { moves } = plan(seconds);
  const frames = Math.round(seconds * FPS);
  const step = Math.round(MOVE * FPS);
  const rests = moves + 1;
  const hold = frames - moves * step;
  const spots = [sp.A, sp.B];
  const pictures = [await still(sp.A), moves ? await still(sp.B) : null];
  const films = [moves > 0 ? await film(makeMove(sp.A, sp.B, sp.k, W, 11), MOVE) : null, moves > 1 ? await film(makeMove(sp.B, sp.A, sp.k, W, 23), MOVE) : null];
  const samples = [];
  let side = 0; let used = 0;
  for (let i = 0; i < rests; i += 1) {
    const until = Math.round(((i + 1) * hold) / rests);
    samples.push({ png: pictures[side], ticks: Math.max(1, until - used) });
    used = until;
    if (i < moves) { films[side].forEach((p) => samples.push({ png: p, ticks: 1 })); side = 1 - side; }
  }
  // Écran de fin : la poussière quitte le coin et forme le grand logo
  const last = makeMove(spots[side], sp.E, sp.k, W, 37);
  prepared(sp.tag, sp.k);
  const finale = await film((c, t) => {
    last(c, 0.1 + t * 1.55); // un peu plus rapide que les autres voyages
    const f = clamp01((t - 1.75) / 0.5);
    if (f > 0) drawLogo(c, sp.tag, () => true, f * 0.72);
  }, 2.35);
  finale.forEach((p) => samples.push({ png: p, ticks: 1 }));
  samples[samples.length - 1].ticks = Math.max(1, Math.round(END * FPS) - finale.length + 6);
  return mov(samples, W, H);
}

// Photo : la signature, avec un peu de poussière qui s'en échappe
async function imageSign({ W, H, name }) {
  const sp = sprites(W, H, name);
  const cv = new Canvas(W, H);
  const rand = rng(5);
  const { s, x, y } = prepared(sp.B, sp.k);
  drawLogo(cv, sp.B, () => true);
  for (let i = 0; i < 420; i += 1) {
    const d = rand() ** 2.2; const X = Math.round(x + s.w * 0.12 - d * 130 * sp.k + rand() * 26 * sp.k);
    const Y = Math.round(y + s.h * (0.15 + rand() * 0.6) + Math.sin(d * 5 + 0.6) * 18 * sp.k + (rand() - 0.5) * 34 * d * sp.k);
    const alpha = (1 - d) * (0.35 + rand() * 0.6);
    const size = rand() < 0.35 ? 2 : 1;
    for (let j = 0; j < size; j += 1) for (let q = 0; q < size; q += 1) cv.put(X + q, Y + j, rand() < 0.3 ? 4 : 0, alpha);
  }
  return png(cv);
}

module.exports = { videoSign, imageSign, plan, FPS, END };
