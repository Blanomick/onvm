const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const db = require('../db'); // Connexion à PostgreSQL
const router = express.Router();

const crypto = require('crypto');
const { sendMail, mailerConfigured } = require('../utils/mailer');

// La clé doit venir de Render (variable JWT_SECRET), jamais du code :
// ce dépôt est public, une clé écrite ici permettrait de se connecter à
// n'importe quel compte.
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  console.error('[AUTH] JWT_SECRET absent : les connexions sont impossibles tant qu’il n’est pas défini sur Render.');
}
const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://onv.netlify.app').replace(/\/+$/, '');

// 🔹 Fonction pour créer un jeton JWT sécurisé
const createToken = (user) => {
    return jwt.sign(
        { id: user.id, email: user.email, username: user.username },
        JWT_SECRET,
        { expiresIn: '60d' } // renouvelé automatiquement par l'appli (/refresh)
    );
};

// 🔹 INSCRIPTION D'UN UTILISATEUR
router.post('/register', async (req, res) => {
    try {
        const { username, password, referral_code } = req.body;
        const email = String(req.body.email || '').trim().toLowerCase() || null;
        const phoneLib = require('./phone');
        const phone = req.body.phone ? phoneLib.normPhone(req.body.phone) : null;

        // Le numéro est obligatoire (l'e-mail est en plus, au choix)
        if (!username || !password || !req.body.phone) {
            return res.status(400).json({ message: 'Indique ton nom, ton numéro de téléphone et ton mot de passe.' });
        }
        if (String(username).includes('@')) {
            return res.status(400).json({ message: 'Choisis un nom, pas ton adresse e-mail. Exemple : Koffi Yao' });
        }
        if (req.body.phone && !phone) {
            return res.status(400).json({ message: 'Numéro invalide. Exemple : 07 07 12 34 56' });
        }
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ message: 'Adresse e-mail invalide.' });
        }
        await phoneLib.ensurePhone();

        // Vérifier si l'utilisateur existe déjà
        if (await db('users').whereRaw('LOWER(username) = ?', [String(username).trim().toLowerCase()]).first('id')) {
            return res.status(400).json({ message: 'Ce nom d’utilisateur est déjà pris.' });
        }
        if (email && await db('users').whereRaw('LOWER(email) = ?', [email]).first('id')) {
            return res.status(400).json({ message: 'Cet e-mail a déjà un compte. Connecte-toi.' });
        }
        if (phone && await db('users').where({ phone }).first('id')) {
            return res.status(400).json({ message: 'Ce numéro a déjà un compte. Connecte-toi.' });
        }
         

        
let referred_by_user_id = null;

if (referral_code) {
  const refCode = String(referral_code).trim().toLowerCase();
  const inviter = await db('users').whereRaw('LOWER(referral_code) = ?', [refCode]).first()
    || await db('users').whereRaw('LOWER(username) = ?', [refCode]).first();
  if (inviter) {
    referred_by_user_id = inviter.id;
  } else {
    return res.status(400).json({ message: "Code de parrainage invalide." });
  }
}

        const hashedPassword = await bcrypt.hash(password, 10);

      
      const generatedReferralCode = username + Math.floor(1000 + Math.random() * 9000);
  
      const [newUser] = await db('users')
  .insert({
    username,
    email,
    phone,
    password: hashedPassword,
    profilePicture: 'https://onvm.org/uploads/default-profile.png',
    bio: '',
    isAdmin: false,
    referral_code: generatedReferralCode,
    referred_by_user_id
  })
  .returning(['id', 'username', 'email', 'phone', 'profilePicture', 'referral_code', 'referred_by_user_id']);

        // Parrainage : date d'arrivée (classement de la semaine) + notif au parrain
        try {
          const col = await require('./referral').joinedColumn();
          if (col === 'joined_at') await db('users').where({ id: newUser.id }).update({ joined_at: db.fn.now() });
          if (referred_by_user_id) {
            await db('notifications').insert({
              user_id: referred_by_user_id, actor_id: newUser.id, type: 'referral_join',
              entity_type: 'user', entity_id: newUser.id, metadata: { actor_username: newUser.username },
            }).onConflict(['type', 'user_id', 'actor_id', 'entity_type', 'entity_id']).ignore();
          }
        } catch (e) {
          console.warn('[PARRAINAGE]', e.message);
        }

        const token = createToken(newUser);
        res.status(201).json({ message: 'Utilisateur inscrit avec succès.', user: newUser, token });

    } catch (error) {
        console.error('[ERREUR] Inscription échouée :', error.stack);
        res.status(500).json({ message: 'Erreur serveur. Réessaie dans un instant.' });
    }
});

// 🔹 CONNEXION D'UN UTILISATEUR
router.post('/login', async (req, res) => {
    try {
        const { password } = req.body;
        // Identifiant : e-mail, numéro de téléphone ou nom d'utilisateur
        const id = String(req.body.identifier || req.body.email || req.body.phone || '').trim();

        if (!id || !password) {
            return res.status(400).json({ message: 'Identifiant et mot de passe requis.' });
        }

        const phoneLib = require('./phone');
        await phoneLib.ensurePhone().catch(() => undefined);
        let user = null;
        if (id.includes('@')) {
            user = await db('users').whereRaw('LOWER(email) = ?', [id.toLowerCase()]).first();
            if (!user) {
                // Ancienne appli (champ « e-mail » obligatoire) : « 0707123456@onvm.ci » ou
                // « pseudo@onvm.ci » permet de se connecter avec son numéro ou son pseudo
                const local = id.split('@')[0].trim();
                if (phoneLib.looksLikePhone(local)) {
                    const phone = phoneLib.normPhone(local);
                    user = phone ? await db('users').where({ phone }).first() : null;
                }
                if (!user && local) user = await db('users').whereRaw('LOWER(username) = ?', [local.toLowerCase()]).first();
            }
        } else if (phoneLib.looksLikePhone(id)) {
            const phone = phoneLib.normPhone(id);
            user = phone ? await db('users').where({ phone }).first() : null;
        }
        if (!user) user = await db('users').whereRaw('LOWER(username) = ?', [id.toLowerCase()]).first();

        // Même message dans tous les cas : on ne révèle pas quels comptes existent
        const isMatch = user ? await bcrypt.compare(password, user.password || '') : false;
        if (!user || !isMatch) {
            return res.status(400).json({ message: 'Identifiant ou mot de passe incorrect.' });
        }

        const token = createToken(user);
        delete user.password; // Supprimer le mot de passe avant d'envoyer la réponse

        res.status(200).json({ message: 'Connexion réussie.', user, token });

    } catch (error) {
        console.error("[ERREUR] Connexion échouée :", error);
        res.status(500).json({ message: 'Erreur serveur. Réessaie dans un instant.' });
    }
});

// 🔹 MIDDLEWARE DE VÉRIFICATION DU TOKEN
const verifyToken = (req, res, next) => {
    try {
        const token = req.header('Authorization')?.replace('Bearer ', '');

        if (!token) {
            return res.status(403).json({ message: 'Accès refusé, jeton manquant.' });
        }

        jwt.verify(token, JWT_SECRET, (err, decoded) => {
            if (err) {
                return res.status(401).json({ message: 'Jeton invalide.' });
            }
            req.user = decoded;
            next();
        });

    } catch (error) {
        console.error("[ERREUR] Vérification du token échouée :", error);
        res.status(500).json({ message: 'Erreur serveur.', error: error.message });
    }
};

// 🔹 RENOUVELER LA SESSION (tant que la clé actuelle est encore valable)
router.post('/refresh', verifyToken, async (req, res) => {
    try {
        const user = await db('users').where({ id: req.user.id }).first();
        if (!user) return res.status(401).json({ message: 'Compte introuvable.' });
        delete user.password;
        res.json({ token: createToken(user), user });
    } catch (error) {
        console.error('[AUTH] Renouvellement :', error.message);
        res.status(500).json({ message: 'Erreur serveur.' });
    }
});

// 🔹 CHANGER SON NOM (comptes créés avec l'e-mail comme nom, ou simple changement)
router.put('/username', verifyToken, async (req, res) => {
    try {
        const name = String(req.body?.username || '').trim().replace(/\s+/g, ' ');
        if (name.length < 2 || name.length > 30) {
            return res.status(400).json({ message: 'Ton nom doit faire entre 2 et 30 caractères.' });
        }
        if (name.includes('@') || !/^[\p{L}\p{N} _.'’-]+$/u.test(name)) {
            return res.status(400).json({ message: 'Utilise seulement des lettres, des chiffres et des espaces.' });
        }
        const taken = await db('users')
            .whereRaw('LOWER(username) = ?', [name.toLowerCase()])
            .whereNot({ id: req.user.id })
            .first('id');
        if (taken) return res.status(400).json({ message: 'Ce nom est déjà pris. Ajoute une initiale ou un chiffre.' });

        await db('users').where({ id: req.user.id }).update({ username: name });
        const user = await db('users').where({ id: req.user.id }).first();
        if (!user) return res.status(404).json({ message: 'Compte introuvable.' });
        delete user.password;
        res.json({ token: createToken(user), user });
    } catch (error) {
        console.error('[AUTH] Changement de nom :', error.message);
        res.status(500).json({ message: 'Erreur serveur.' });
    }
});

// 🔹 RÉCUPÉRATION DES INFORMATIONS DE L'UTILISATEUR CONNECTÉ
router.get('/me', verifyToken, async (req, res) => {
    try {
        const user = await db('users')
            .select('id', 'username', 'email', 'profilePicture')
            .where({ id: req.user.id })
            .first();

        if (!user) {
            return res.status(404).json({ message: 'Utilisateur non trouvé.' });
        }

        res.status(200).json(user);
    } catch (error) {
        console.error("[ERREUR] Erreur lors de la récupération de l'utilisateur :", error);
        res.status(500).json({ message: 'Erreur serveur.', error: error.message });
    }
});

// 🔹 MOT DE PASSE OUBLIÉ (lien secret par e-mail, valable 1 heure)
let resetReady = null;
function ensureResetTable() {
    if (!resetReady) {
        resetReady = (async () => {
            if (!(await db.schema.hasTable('password_resets'))) {
                await db.schema.createTable('password_resets', (t) => {
                    t.increments('id').primary();
                    t.integer('user_id').notNullable().index();
                    t.string('token_hash', 64).notNullable().unique();
                    t.timestamp('expires_at').notNullable();
                    t.timestamp('used_at').nullable();
                    t.timestamp('created_at').defaultTo(db.fn.now());
                });
            }
        })().catch((error) => {
            resetReady = null;
            throw error;
        });
    }
    return resetReady;
}

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');
const resetAttempts = new Map(); // limite simple : 3 demandes / 15 min par e-mail

router.post('/forgot-password', async (req, res) => {
    const email = String(req.body?.email || '').trim().toLowerCase();
    // Réponse identique que le compte existe ou non
    const answer = { message: 'Si un compte existe avec cet e-mail, un lien vient d’être envoyé.' };
    if (!email) return res.status(400).json({ message: 'Indique ton adresse e-mail.' });
    if (!mailerConfigured()) {
        console.error('[AUTH] Mot de passe oublié : aucun service e-mail configuré.');
        return res.status(503).json({ message: 'L’envoi d’e-mails n’est pas encore activé. Contacte le support.' });
    }

    const now = Date.now();
    const recent = (resetAttempts.get(email) || []).filter((t) => now - t < 15 * 60000);
    if (recent.length >= 3) return res.json(answer);
    resetAttempts.set(email, [...recent, now]);

    try {
        await ensureResetTable();
        const user = await db('users').whereRaw('LOWER(email) = ?', [email]).first();
        if (!user) return res.json(answer);

        const token = crypto.randomBytes(32).toString('base64url');
        await db('password_resets').where({ user_id: user.id }).whereNull('used_at').update({ used_at: new Date() });
        await db('password_resets').insert({
            user_id: user.id,
            token_hash: hashToken(token),
            expires_at: new Date(now + 60 * 60000),
        });

        const link = `${FRONTEND_URL}/reset-password?token=${encodeURIComponent(token)}`;
        const name = String(user.username || '').replace(/[<>&"]/g, '');
        await sendMail({
            to: user.email,
            subject: 'Réinitialise ton mot de passe ONVM',
            text: `Bonjour ${name},\n\nPour choisir un nouveau mot de passe, ouvre ce lien (valable 1 heure) :\n${link}\n\nSi tu n'as rien demandé, ignore cet e-mail.`,
            html: `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto;color:#0a0a0b">
              <h2 style="margin:0 0 12px">Bonjour ${name},</h2>
              <p>Tu as demandé à changer ton mot de passe ONVM.</p>
              <p style="margin:24px 0"><a href="${link}" style="background:#7c5cff;color:#fff;padding:14px 22px;border-radius:12px;text-decoration:none;font-weight:bold">Choisir un nouveau mot de passe</a></p>
              <p style="color:#5f5f68;font-size:13px">Ce lien est valable 1 heure. Si tu n’as rien demandé, ignore cet e-mail : ton mot de passe ne change pas.</p>
            </div>`,
        });
        res.json(answer);
    } catch (error) {
        console.error('[AUTH] Mot de passe oublié :', error.message);
        res.status(500).json({ message: 'Envoi impossible pour le moment. Réessaie plus tard.' });
    }
});

router.post('/reset-password', async (req, res) => {
    const token = String(req.body?.token || '');
    const password = String(req.body?.password || req.body?.newPassword || '');
    if (!token) return res.status(400).json({ message: 'Lien invalide. Refais une demande.' });
    if (password.length < 8) return res.status(400).json({ message: 'Le mot de passe doit faire au moins 8 caractères.' });
    try {
        await ensureResetTable();
        const reset = await db('password_resets').where({ token_hash: hashToken(token) }).first();
        if (!reset || reset.used_at || new Date(reset.expires_at).getTime() < Date.now()) {
            return res.status(400).json({ message: 'Ce lien a expiré ou a déjà servi. Refais une demande.' });
        }
        await db('users').where({ id: reset.user_id }).update({ password: await bcrypt.hash(password, 10) });
        await db('password_resets').where({ id: reset.id }).update({ used_at: new Date() });
        res.json({ message: 'Mot de passe changé. Tu peux te connecter.' });
    } catch (error) {
        console.error('[AUTH] Réinitialisation :', error.message);
        res.status(500).json({ message: 'Erreur serveur. Réessaie.' });
    }
});

// 🔹 CONNEXION AVEC GOOGLE (jeton vérifié auprès de Google)
router.post('/google', async (req, res) => {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const credential = String(req.body?.credential || '');
    if (!clientId) return res.status(503).json({ message: 'La connexion Google n’est pas activée.' });
    if (!credential) return res.status(400).json({ message: 'Jeton Google manquant.' });
    try {
        const { google } = require('googleapis');
        const ticket = await new google.auth.OAuth2(clientId).verifyIdToken({ idToken: credential, audience: clientId });
        const payload = ticket.getPayload();
        if (!payload?.email || payload.email_verified === false) {
            return res.status(400).json({ message: 'Compte Google sans e-mail vérifié.' });
        }
        const email = payload.email.toLowerCase();

        let user = await db('users').whereRaw('LOWER(email) = ?', [email]).first();
        let created = false;
        if (!user) {
            // Pseudo unique à partir du nom Google
            const base = String(payload.given_name || payload.name || email.split('@')[0])
                .normalize('NFD').replace(/[̀-ͯ]/g, '')
                .replace(/[^A-Za-z0-9_.]/g, '').slice(0, 20) || 'membre';
            let username = base;
            for (let i = 0; i < 5 && (await db('users').where({ username }).first()); i += 1) {
                username = `${base}${Math.floor(1000 + Math.random() * 9000)}`;
            }
            const [inserted] = await db('users')
                .insert({
                    username,
                    email,
                    password: await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10),
                    profilePicture: payload.picture || 'https://onvm.org/uploads/default-profile.png',
                    bio: '',
                    isAdmin: false,
                    referral_code: username + Math.floor(1000 + Math.random() * 9000),
                })
                .returning(['id']);
            user = await db('users').where({ id: inserted.id ?? inserted }).first();
            created = true;
        }

        const token = createToken(user);
        delete user.password;
        res.json({ message: 'Connexion réussie.', user, token, created });
    } catch (error) {
        console.error('[AUTH] Google :', error.message);
        res.status(401).json({ message: 'Connexion Google refusée. Réessaie.' });
    }
});

// 🔹 EXPORT DU ROUTEUR
module.exports = router;
