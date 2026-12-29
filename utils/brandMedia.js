// Adresse Cloudinary d'une photo ou d'une vidéo signée ONVM.
// La signature en poussière est dessinée par utils/dustSign.js.
const crypto = require('crypto');
const { END } = require('./dustSign');

const BLACK = 'onvm_brand/noir';
const MAX_SECONDS = 87; // + 3 s de fin = 90 s, la limite d'un statut WhatsApp
const VERSION = 'p4'; // à changer si le dessin de la signature change

const layer = (id) => id.replace(/\//g, ':');
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const round = (n) => Number(n.toFixed(2));

function cleanName(name) {
  const n = String(name || '').normalize('NFC').replace(/[^\p{L}\p{N} ._-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  return n || 'onvm';
}

// Taille finale : 720 de large (ou 1280 de haut pour les formats très longs)
function frame(width, height) {
  const w = Number(width) || 720;
  const h = Number(height) || 1280;
  const k = Math.min(720 / w, 1280 / h);
  return { W: even(w * k), H: even(h * k) };
}
const signId = (...parts) => `onvm_sign/${crypto.createHash('sha1').update([VERSION, ...parts].join('|')).digest('hex').slice(0, 18)}`;

function videoPlan({ width, height, duration, start = 0, length, name }) {
  const total = Math.max(1, Number(duration) || MAX_SECONDS);
  const from = Math.min(Math.max(0, Number(start) || 0), Math.max(0, total - 1));
  const seconds = round(Math.min(MAX_SECONDS, total - from, Math.max(1, Number(length) || MAX_SECONDS)));
  const { W, H } = frame(width, height);
  const label = cleanName(name);
  const sign = signId('video', label, W, H, seconds);
  return {
    W, H, seconds, name: label, sign,
    raw: [
      `so_${round(from)},du_${seconds}`, `c_pad,w_${W},h_${H},b_black`, 'fps_30',
      `du_${END},fl_splice,l_${layer(BLACK)}`, `c_pad,w_${W},h_${H},b_rgb:0A0A0B`, 'fl_layer_apply',
      `l_video:${layer(sign)}`, 'fl_layer_apply,g_north_west,x_0,y_0',
      'vc_h264,ac_aac,q_auto',
    ].join('/'),
  };
}

function imagePlan({ width, height, name }) {
  const { W, H } = frame(width, height);
  const label = cleanName(name);
  const sign = signId('image', label, W, H);
  return { W, H, name: label, sign, raw: `c_pad,w_${W},h_${H},b_black/l_${layer(sign)}/fl_layer_apply,g_north_west,x_0,y_0/q_auto:good` };
}

module.exports = { videoPlan, imagePlan, cleanName, BLACK, MAX_SECONDS };
