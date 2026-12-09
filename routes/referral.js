const express = require('express');
const router = express.Router();
const db = require('../db');
const crypto = require('crypto');

// Générer un code unique
const generateReferralCode = () => crypto.randomBytes(4).toString('hex');

// Route pour générer le lien d’invitation de l’utilisateur
router.get('/generate-link/:userId', async (req, res) => {
  const { userId } = req.params;

  try {
    // Vérifie si un code existe déjà
    const user = await db('users').where({ id: userId }).first();

    if (user.referral_code) {
      return res.json({ referralLink: `https://onvm.org/invite/${user.referral_code}` });
    }

    // Sinon, on en crée un
    const code = generateReferralCode();

    await db('users').where({ id: userId }).update({ referral_code: code });

    res.json({ referralLink: `https://onvm.org/invite/${code}` });
  } catch (err) {
    console.error('[ERREUR] Génération de lien :', err.message);
    res.status(500).json({ message: "Erreur serveur" });
  }
});

// Route pour retrouver un utilisateur via le code
router.get('/who-invited/:code', async (req, res) => {
  const { code } = req.params;

  try {
    const user = await db('users').where({ referral_code: code }).first();
    if (!user) return res.status(404).json({ message: "Code invalide" });

    res.json({ invitedBy: { id: user.id, username: user.username, profilePicture: user.profilePicture } });
  } catch (err) {
    console.error('[ERREUR] Recherche parrain :', err.message);
    res.status(500).json({ message: "Erreur serveur" });
  }
});


// ------------------------------------------------------------------
// Parrainage « invite, grimpe, gagne » : paliers, classement de la semaine
// ------------------------------------------------------------------
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://onv.netlify.app').replace(/\/+$/, '');
const TIERS = [
  { id: 'bronze', emoji: '🥉', min: 5, label: 'Bronze' },
  { id: 'silver', emoji: '🥈', min: 10, label: 'Argent' },
  { id: 'gold', emoji: '🥇', min: 25, label: 'Ambassadeur' },
];

let joinedCol = null;
async function joinedColumn() {
  if (joinedCol) return joinedCol;
  const cols = await db('users').columnInfo();
  if (cols.created_at) joinedCol = 'created_at';
  else {
    if (!cols.joined_at) {
      await db.schema.alterTable('users', (t) => t.timestamp('joined_at', { useTz: true }).nullable());
      await db.raw('ALTER TABLE users ALTER COLUMN joined_at SET DEFAULT NOW()');
    }
    joinedCol = 'joined_at';
  }
  return joinedCol;
}

function weekStart() {
  const d = new Date();
  const day = (d.getUTCDay() + 6) % 7; // lundi = 0
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day));
}

router.get('/stats/:userId', async (req, res) => {
  const userId = Number(req.params.userId);
  try {
    const col = await joinedColumn();
    const me = await db('users').where({ id: userId }).first();
    if (!me) return res.status(404).json({ message: 'Utilisateur introuvable' });
    let code = me.referral_code;
    if (!code) {
      code = generateReferralCode();
      await db('users').where({ id: userId }).update({ referral_code: code });
    }
    const since = weekStart();
    const [{ n: total }] = await db('users').where({ referred_by_user_id: userId }).count('* as n');
    const [{ n: week }] = await db('users').where({ referred_by_user_id: userId }).where(col, '>=', since).count('* as n');

    const commune = me.commune || null;
    let board = db('users as i')
      .join('users as p', 'p.id', 'i.referred_by_user_id')
      .where(`i.${col}`, '>=', since)
      .groupBy('p.id', 'p.username', 'p.profilePicture')
      .select('p.id', 'p.username', 'p.profilePicture')
      .count('* as n')
      .orderBy('n', 'desc')
      .limit(10);
    if (commune) board = board.where('p.commune', commune);
    const rows = (await board.catch(() => [])).map((r) => ({ ...r, n: Number(r.n) }));
    let rank = rows.findIndex((r) => Number(r.id) === userId) + 1;
    if (!rank && Number(week) > 0) rank = rows.length + 1;

    const t = Number(total);
    const tier = [...TIERS].reverse().find((x) => t >= x.min) || null;
    const next = TIERS.find((x) => t < x.min) || null;
    const recent = await db('users').where({ referred_by_user_id: userId })
      .select('id', 'username', 'profilePicture').orderBy('id', 'desc').limit(12);

    return res.json({
      code,
      link: `${FRONTEND_URL}/auth?ref=${encodeURIComponent(code)}`,
      total: t,
      week: Number(week),
      rank: rank || null,
      commune,
      tiers: TIERS,
      tier,
      next,
      leaderboard: rows,
      recent,
    });
  } catch (err) {
    console.error('[PARRAINAGE stats]', err.message);
    return res.status(500).json({ message: 'Erreur serveur' });
  }
});

module.exports = router;
module.exports.joinedColumn = joinedColumn;
