// Fabrique l'adresse Cloudinary d'une photo ou d'une vidéo signée ONVM :
// logo + @nom qui changent de coin, puis 2 secondes de fin avec le logo.
const SIGN = 'onvm_brand/signature';
const END = 'onvm_brand/fin';
const END_SECONDS = 2;
const MAX_SECONDS = 88; // + 2 s de fin = 90 s, la limite d'un statut WhatsApp

const layer = (id) => `l_${id.replace(/\//g, ':')}`;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const round = (n) => Number(n.toFixed(2));

function cleanName(name) {
  const n = String(name || '').normalize('NFC').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  return n || 'onvm';
}
const text = (value, size, extra = 'co_white') =>
  `l_text:Arial_${size}_bold:${encodeURIComponent(`@${value}`)},${extra}`;

// Taille finale : 720 de large (ou 1280 de haut pour les formats très longs)
function frame(width, height) {
  const w = Number(width) || 720;
  const h = Number(height) || 1280;
  const k = Math.min(720 / w, 1280 / h);
  return { W: even(w * k), H: even(h * k) };
}

function corner(gravity, W, H, name, when, sign) {
  const x = 22;
  const y = Math.round(H * (gravity === 'north_west' ? 0.16 : 0.14));
  const top = gravity === 'north_west';
  const w = Math.round(Math.min(W, H) * 0.25);
  const h = Math.round(w * 0.42);
  const size = Math.max(16, Math.round(w * 0.14));
  const t = when ? `,${when}` : '';
  return [
    layer(sign), `c_scale,w_${w}`, `fl_layer_apply,g_${gravity},x_${x},y_${top ? y : y + size + 4}${t}`,
    text(name, size, 'co_white,bo_1px_solid_rgb:00000000'), `e_shadow:60,x_1,y_1,co_black`,
    `fl_layer_apply,g_${gravity},x_${x + 8},y_${top ? y + h : y}${t}`,
  ];
}

function videoTransform({ width, height, duration, start = 0, length, name, sign = SIGN, end = END }) {
  const total = Math.max(1, Number(duration) || MAX_SECONDS);
  const from = Math.min(Math.max(0, Number(start) || 0), Math.max(0, total - 1));
  const len = round(Math.min(MAX_SECONDS, total - from, Math.max(1, Number(length) || MAX_SECONDS)));
  const { W, H } = frame(width, height);
  const n = cleanName(name);
  const half = round(len / 2);
  const k = Math.min(W, H) / 720;
  return {
    seconds: len,
    raw: [
      `so_${round(from)},du_${len}`,
      `c_pad,w_${W},h_${H},b_black`,
      ...corner('north_west', W, H, n, `so_0,eo_${half}`, sign),
      ...corner('south_east', W, H, n, `so_${half},eo_${len}`, sign),
      `du_${END_SECONDS},fl_splice,${layer(end)}`, `c_pad,w_${W},h_${H},b_rgb:0A0A0B`, 'fl_layer_apply',
      text(n, Math.max(16, Math.round(38 * k))), `fl_layer_apply,g_center,y_${Math.round(125 * k)},so_${len}`,
      'vc_h264,ac_aac,q_auto',
    ].join('/'),
  };
}

function imageTransform({ width, height, name, sign = SIGN }) {
  const { W, H } = frame(width, height);
  return { raw: [`c_pad,w_${W},h_${H},b_black`, ...corner('south_east', W, H, cleanName(name), '', sign), 'q_auto:good'].join('/') };
}

module.exports = { videoTransform, imageTransform, cleanName, SIGN, END, MAX_SECONDS };
