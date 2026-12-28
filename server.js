require("dotenv").config();

// Tolère la clé Cloudinary mal nommée sur Render (« UDINARY_API_SECRET »)
if (!process.env.CLOUDINARY_API_SECRET) {
  const fallback = process.env.UDINARY_API_SECRET || process.env.CLOUDINARY_SECRET;
  if (fallback) {
    process.env.CLOUDINARY_API_SECRET = fallback;
    console.warn("[CONFIG] CLOUDINARY_API_SECRET absent : clé UDINARY_API_SECRET utilisée à la place.");
  } else {
    console.error("[CONFIG] CLOUDINARY_API_SECRET absent : aucun envoi de photo ou vidéo ne fonctionnera.");
  }
}
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const path = require('path');
const knex = require('knex'); // Import de Knex
const morgan = require('morgan'); // Ajout de morgan pour les logs HTTP
const multer = require('multer'); // Ajout de multer pour la gestion des fichiers
const authRoutes = require('./routes/auth'); // Routes d'authentification
const publicationsRoutes = require('./routes/publications'); // Routes des publications
const storiesRoutes = require('./routes/stories');
const uploadsRoutes = require('./routes/uploads'); // Routes pour l'upload de fichiers
const usersRoutes = require('./routes/users'); // Routes pour la gestion des utilisateurs
const adminAuthRoutes = require('./routes/AdminAuth'); // Routes d'authentification Admin
const communitiesRoutes = require('./routes/communities'); // Routes pour les communautés
const searchRoutes = require('./routes/search'); // Route de recherche
const walletRoutes = require('./routes/wallet');
const messagesRoutes = require('./routes/messages');
const conversationsRoutes = require('./routes/conversations');
const notificationsRoutes = require('./routes/notifications');
const voiceNotesRoutes = require('./routes/voiceNotes');
const groupRoutes = require('./routes/groups');
const {
  initializeSafetyReports,
  createSafetyReportsRouter,
} = require("./routes/safetyReports");

const http = require('http');
const { Server } = require('socket.io');
const liveSessions = {};


const app = express();




// ✅ Ajoute ces middlewares ici
app.use(express.json()); 
app.use(express.urlencoded({ extended: true }));

// Adresses autorisées à appeler le serveur (site Netlify, domaine, appli mobile)
const ALLOWED_ORIGINS = [
  "https://onvm.org",
  "https://www.onvm.org",
  "https://onv.netlify.app",
  "https://onvme.netlify.app",
  "http://localhost:3000",
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
  ...(process.env.EXTRA_ORIGINS || "").split(",").map((o) => o.trim()).filter(Boolean),
];
// Aperçus Netlify (ex : https://deploy-preview-12--onv.netlify.app)
const NETLIFY_PREVIEW = /^https:\/\/[a-z0-9-]+--(onv|onvme)\.netlify\.app$/i;
// Site ONVM hébergé sur Render (ex : https://onvm-frontend.onrender.com)
const RENDER_SITE = /^https:\/\/onvm[a-z0-9-]*\.onrender\.com$/i;

function originAllowed(origin, callback) {
  if (!origin || ALLOWED_ORIGINS.includes(origin) || NETLIFY_PREVIEW.test(origin) || RENDER_SITE.test(origin)) {
    return callback(null, true);
  }
  console.warn(`[CORS] Origine refusée : ${origin}`);
  return callback(null, false);
}

app.use(cors({
 origin: originAllowed,
  methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  credentials: true,
}));



app.use(express.json());
app.use(express.urlencoded({ extended: true }));


// Définir directement les variables importantes dans le fichier


const NODE_ENV = process.env.NODE_ENV || 'development'; // Définit l'environnement

// Choix de la base de données
const DATABASE_URL = process.env.DATABASE_URL;
const JWT_SECRET = process.env.JWT_SECRET;
const PORT = process.env.PORT || 5000;
// Logs pour vérifier les valeurs des variables d'environnement
console.log(`[INFO] Environnement : ${NODE_ENV}`);

console.log(`[INFO] PORT : ${PORT}`);

if (!DATABASE_URL) {
  console.error('[ERREUR] L\'URL de la base de données n\'est pas définie.');
  process.exit(1);
}

if (!JWT_SECRET) {
  console.error('[ERREUR] Le secret JWT n\'est pas défini.');
  process.exit(1);
}


// Afficher les valeurs des variables pour vérifier leur chargement
console.log(`[INFO] Environnement : ${NODE_ENV}`);
console.log(`[INFO] Connexion à la base de données en mode ${NODE_ENV}`);
console.log(`[INFO] PORT utilisé : ${PORT}`);



// Vérifications des variables critiques
if (!DATABASE_URL) {
  console.error('[ERREUR] L\'URL de la base de données n\'est pas définie.');
  process.exit(1); // Arrête le processus si l'URL est manquante
}

if (!JWT_SECRET) {
  console.error('[ERREUR] Le secret JWT n\'est pas défini.');
  process.exit(1); // Arrête le processus si le secret JWT est manquant
}

// Configuration de Knex avec la base d
// 

const db = knex({
  client: 'pg',
  connection: {
    connectionString: DATABASE_URL,
    ssl: { rejectUnauthorized: false }
  },
  pool: {
    min: 1,
    max: 5,
    acquireTimeoutMillis: 30000,
    idleTimeoutMillis: 10000,
  },
});


// Fonction pour tester la connexion à la base de données
const testDatabaseConnection = async () => {
  try {
    console.log('[INFO] Test de connexion à la base de données PostgreSQL...');
    await db.raw('SELECT 1');
    console.log('[INFO] Connexion réussie à la base de données PostgreSQL.');
  } catch (err) {
    console.error('[ERREUR] Impossible de se connecter à la base de données PostgreSQL :', err.message);
    process.exit(1); // Arrête le processus en cas d'échec
  }
};

// Appelez cette fonction directement au démarrage



// Configuration de multer pour la gestion des fichiers

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => {
      cb(null, 'uploads/'); // Dossier où les fichiers seront stockés
    },
    filename: (req, file, cb) => {
      cb(null, `${Date.now()}_${file.originalname}`); // Génère un nom unique pour chaque fichier
    },
  }),
  limits: { fileSize: 200 * 1024 * 1024 }, // Limite de taille à 200 Mo
});

// Configuration Socket.IO


const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: originAllowed,
    methods: ["GET", "POST"],
    credentials: true,
  },
});

const push = require("./push");
const callsApi = require("./calls")(io, db, push);
require("./lives")(io, db, callsApi.iceServers);

// État du relais des appels (sans rien révéler de secret) : sert à vérifier
// que les appels internationaux passeront.
app.get('/api/calls/relay-status', async (req, res) => {
  try {
    const servers = await callsApi.iceServers(0);
    const urls = servers.flatMap((s) => (Array.isArray(s.urls) ? s.urls : [s.urls])).filter(Boolean);
    const turn = urls.filter((u) => /^turns?:/.test(u));
    res.json({
      relay: turn.length ? (process.env.CLOUDFLARE_TURN_KEY_ID ? 'cloudflare' : 'turn') : 'aucun',
      ok: turn.length > 0,
      udp: turn.some((u) => /^turn:/.test(u) && !/transport=tcp/.test(u)),
      tcp: turn.some((u) => /^turn:/.test(u) && /transport=tcp/.test(u)),
      tls: turn.some((u) => /^turns:/.test(u)),
      cloudflareKeys: Boolean(process.env.CLOUDFLARE_TURN_KEY_ID && process.env.CLOUDFLARE_TURN_API_TOKEN),
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});
require("./moments")(app, db, push);
const installMessaging = require("./messaging");

// Export `io` pour utilisation dans d'autres fichiers
module.exports.io = io;

// Ajout de Socket.IO au contexte des requêtes
app.use((req, res, next) => {
  req.io = io;
  next();
});


// Logs pour les requêtes entrant
app.use(morgan('dev'));

// Ajout de logs pour chaque requête
app.use((req, res, next) => {
  console.log(`[LOG] ${req.method} ${req.url} - Reçu à ${new Date().toISOString()}`);
  next();
});

// Gestion des fichiers statiques pour les uploads

// Photo de profil par défaut : le dossier uploads est vidé à chaque redémarrage,
// on la sert donc depuis le projet lui-même
app.get('/uploads/default-profile.png', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  res.sendFile(path.join(__dirname, 'assets', 'default-profile.png'), { maxAge: '7d' });
});
app.use('/uploads', express.static(path.join(__dirname, 'uploads'), {
  setHeaders: (res) => {
    res.set('Cache-Control', 'no-store'); // Désactive le cache
  },
}));


app.use((req, res, next) => {
  console.log(`${req.method} ${req.url} - Reçu à ${new Date().toISOString()}`);
  next();
});


// Routes principales
app.use('/api/auth', require('./routes/auth'));
app.use('/api/publications', require('./routes/publications'));
app.use('/api/profile-plus', require('./routes/profilePlus'));
app.use('/api/lang', require('./routes/lang'));
app.use('/api/translate', require('./routes/translate'));
app.use('/api/presence', require('./routes/presence'));
app.use('/api/badges', require('./routes/badges'));
app.use('/api/comments-plus', require('./routes/commentsPlus'));
app.use('/api/nouchi', require('./routes/nouchi'));
app.use('/api/referral', require('./routes/referral'));
app.use('/api/scheduled', require('./routes/scheduled'));
app.use('/api/premium', require('./routes/premium'));
app.use('/api/stickers', require('./routes/stickers'));
require('./routes/commentsPlus').attachSockets(io);
app.use('/api/stories', require('./routes/storyPlus'));
app.use('/api/stories', require('./routes/stories'));
app.use('/api/upload', require('./routes/uploads'));
app.use('/api/users', require('./routes/users'));
app.use('/admin-auth', require('./routes/AdminAuth'));
app.use('/api/communities', require('./routes/communities'));
app.use('/api/search', require('./routes/search'));
app.use('/api/phone', require('./routes/phone'));
app.use('/api/notif-plus', require('./routes/notifPlus'));
app.use('/api/wallet', require('./routes/wallet'));
app.use('/api/live', require('./routes/live')(io));
app.use('/api/messages', messagesRoutes);
app.use('/api/conversations', conversationsRoutes);
app.use('/api/notifications', notificationsRoutes);
app.use('/api/voice-notes', voiceNotesRoutes(io));
app.use('/api/groups', groupRoutes);
app.use('/api/group-admin', require('./routes/groupAdmin'));
app.use('/api/share', require('./routes/share'));
app.use('/api/discover', require('./routes/discover'));
app.use("/api/safety-reports", createSafetyReportsRouter(db));
app.use('/api/ota', require('./routes/ota')); // Mises à jour OTA de l'appli Android
app.use('/api/push', push.createRouter(callsApi)); // Notifications même appli fermée

// Route pour la racine du backend
app.get('/', (req, res) => {
  res.status(200).json({ message: 'Bienvenue sur ONVM Backend!' });
});

// Route de test
app.get('/api/test', (req, res) => {
  res.json({ message: 'API connectée avec succès !' });
});






// Gestion des erreurs pour les routes non trouvées (404)
app.use((req, res) => {
  console.error(`[ERREUR] Route non trouvée: ${req.method} ${req.url}`);
  res.status(404).json({ message: 'Ressource non trouvée' });
});

// Gestion des erreurs globales (500)
app.use((err, req, res, next) => {
  console.error(`[ERREUR] Erreur détectée: ${err.stack}`);
  res.status(500).json({ message: 'Erreur interne du serveur' });
});





io.on('connection', (socket) => {
  console.log(`[INFO] Nouvel utilisateur connecté : ${socket.id}`);

  // Écoute pour démarrer un direct
  socket.on('start-live', (data) => {
      try {
          console.log(`[INFO] Direct démarré par ${data.username}`);
          liveSessions[data.userId] = { viewers: [], host: data.username };

          io.emit('notify-live', { 
              username: data.username, 
              userId: data.userId, 
              profilePicture: data.profilePicture 
          });
      } catch (error) {
          console.error(`[ERREUR] Erreur lors du démarrage du live : ${error.message}`);
      }
  });

  // Rejoindre un live existant
  socket.on('join-live', (data) => {
      try {
          const { liveId, username, profilePicture } = data;

          // Vérifie si la session de live existe
          if (!liveSessions[liveId]) {
              liveSessions[liveId] = { viewers: [] };
          }

          // Ajoute l'utilisateur à la session
          liveSessions[liveId].viewers.push({ socketId: socket.id, username, profilePicture });
          socket.join(liveId);

          // Envoie une notification de jointure aux autres spectateurs
          io.to(liveId).emit('user-joined', { username, profilePicture });
          console.log(`[INFO] ${username} a rejoint le live ${liveId}`);
      } catch (error) {
          console.error(`[ERREUR] Erreur lors de la jonction au live : ${error.message}`);
      }
  });

  // Envoie un message dans le live
  socket.on('live-message', ({ liveId, message, username }) => {
      try {
          io.to(liveId).emit('new-message', { message, username });
          console.log(`[INFO] Message reçu de ${username} dans le live ${liveId} : ${message}`);
      } catch (error) {
          console.error(`[ERREUR] Erreur lors de l'envoi du message dans le live : ${error.message}`);
      }
  });

  // Quitter un live
  socket.on('leave-live', ({ liveId, username }) => {
      try {
          socket.leave(liveId);

          // Retire l'utilisateur de la session
          if (liveSessions[liveId]) {
              liveSessions[liveId].viewers = liveSessions[liveId].viewers.filter(user => user.socketId !== socket.id);
          }

          // Notifie les autres utilisateurs du live
          io.to(liveId).emit('user-left', { username });
          console.log(`[INFO] ${username} a quitté le live ${liveId}`);
      } catch (error) {
          console.error(`[ERREUR] Erreur lors du départ du live : ${error.message}`);
      }
  });

  // Écoute pour les réactions pendant le direct
  socket.on('reaction', (data) => {
      try {
          console.log(`[INFO] Réaction reçue de ${data.username} : ${data.reaction}`);
          io.emit('new-reaction', data); // Diffuse la réaction à tous les utilisateurs
      } catch (error) {
          console.error(`[ERREUR] Erreur lors de la gestion de la réaction : ${error.message}`);
      }
  });

  // Écoute pour arrêter un direct
  socket.on('stop-live', (data) => {
      try {
          console.log(`[INFO] Direct arrêté par ${data.username}`);
          io.emit('end-live', { username: data.username });

          // Supprime la session de live
          delete liveSessions[data.userId];
      } catch (error) {
          console.error(`[ERREUR] Erreur lors de l'arrêt du live : ${error.message}`);
      }
  });

  // Déconnexion de l'utilisateur
  socket.on('disconnect', () => {
      try {
          console.log(`[INFO] Utilisateur déconnecté : ${socket.id}`);

          // Parcourt les sessions et retire l'utilisateur
          for (const liveId in liveSessions) {
              liveSessions[liveId].viewers = liveSessions[liveId].viewers.filter(user => user.socketId !== socket.id);
              io.to(liveId).emit('user-left', { userId: socket.id });
          }
      } catch (error) {
          console.error(`[ERREUR] Erreur lors de la déconnexion de l'utilisateur : ${error.message}`);
      }
  });
});


/*
 // Fonction pour vérifier et créer les tables dans la base de données
const initializeDatabase = async () => {
  try {
    const tables = [
      {
        name: 'users',
        schema: `
          CREATE TABLE IF NOT EXISTS users (
            id SERIAL PRIMARY KEY,
            username TEXT UNIQUE NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password TEXT NOT NULL,
            bio TEXT,
            profilePicture TEXT DEFAULT '/uploads/default-profile.png'
          );
        `,
      },
      {
        name: 'publications',
        schema: `
          CREATE TABLE IF NOT EXISTS publications (
            id SERIAL PRIMARY KEY,
            userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
            content TEXT,
            media TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'stories',
        schema: `
          CREATE TABLE IF NOT EXISTS stories (
            id SERIAL PRIMARY KEY,
            userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
            content TEXT,
            media TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'follows',
        schema: `
          CREATE TABLE IF NOT EXISTS follows (
            followerId INTEGER REFERENCES users(id),
            followingId INTEGER REFERENCES users(id),
            PRIMARY KEY (followerId, followingId)
          );
        `,
      },
      {
        name: 'wallet',
        schema: `
          CREATE TABLE IF NOT EXISTS wallet (
            id SERIAL PRIMARY KEY,
            userId INTEGER UNIQUE REFERENCES users(id) ON DELETE CASCADE,
            balance NUMERIC(10, 2) DEFAULT 0,
            lastUpdated TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'transactions',
        schema: `
          CREATE TABLE IF NOT EXISTS transactions (
            id SERIAL PRIMARY KEY,
            userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
            type TEXT NOT NULL,
            amount NUMERIC(10, 2) NOT NULL,
            date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'likes',
        schema: `
          CREATE TABLE IF NOT EXISTS likes (
            id SERIAL PRIMARY KEY,
            userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
            publicationId INTEGER REFERENCES publications(id) ON DELETE CASCADE
          );
        `,
      },
      {
        name: 'commentaires',
        schema: `
          CREATE TABLE IF NOT EXISTS commentaires (
            id SERIAL PRIMARY KEY,
            userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
            publicationId INTEGER REFERENCES publications(id) ON DELETE CASCADE,
            comment TEXT,
            media TEXT,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'retweets',
        schema: `
          CREATE TABLE IF NOT EXISTS retweets (
            id SERIAL PRIMARY KEY,
            userId INTEGER REFERENCES users(id) ON DELETE CASCADE,
            publicationId INTEGER REFERENCES publications(id) ON DELETE CASCADE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'communities',
        schema: `
          CREATE TABLE IF NOT EXISTS communities (
            id SERIAL PRIMARY KEY,
            name TEXT NOT NULL,
            description TEXT,
            created_by INTEGER REFERENCES users(id) ON DELETE CASCADE,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
      {
        name: 'community_members',
        schema: `
          CREATE TABLE IF NOT EXISTS community_members (
            id SERIAL PRIMARY KEY,
            community_id INTEGER REFERENCES communities(id) ON DELETE CASCADE,
            user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
            role TEXT DEFAULT 'member',
            joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
          );
        `,
      },
    ];

    // Parcourir et créer toutes les tables définies
    for (const table of tables) {
      console.log(`[INFO] Vérification de la table "${table.name}"...`);
      await db.raw(table.schema); // Exécute la commande SQL pour créer la table
      console.log(`[INFO] Table "${table.name}" vérifiée ou créée avec succès.`);
    }
  } catch (err) {
    console.error(`[ERREUR] Échec lors de la création des tables : ${err.message}`);
    throw err; // Relance l'erreur pour arrêter l'initialisation en cas d'échec critique
  }
};
*/


/*
// Test de connexion et initialisation des tables
(async () => {
  try {
    console.log('[INFO] Test de connexion à la base de données PostgreSQL...');
    await db.raw('SELECT 1'); // Vérifie la connexion
    console.log('[INFO] Connexion réussie à la base de données PostgreSQL.');

    console.log('[INFO] Initialisation de la base de données...');
    await initializeDatabase(); // Appelle la fonction pour créer les tables
    console.log('[INFO] Base de données initialisée avec succès.');
  } catch (error) {
    console.error(`[ERREUR] Problème lors de la connexion ou de l'initialisation de la base de données : ${error.message}`);
    process.exit(1); // Arrête le serveur si l'initialisation échoue
  }
})();
*/

// Gestion des erreurs globales pour la base de données
db.on('error', (err) => {
  console.error(`[ERREUR] Connexion à la base de données : ${err.message}`);
});

async function startServer() {
  await testDatabaseConnection();

  await initializeSafetyReports(db);

  // Notifications push (appels, messages, activité)
  await push.init(db);
  require('./digest').startDigest();
  require('./routes/scheduled').startScheduler();
  require('./routes/premium').startPremium();

  // Initialise le suivi des lectures et la présence.
  await installMessaging(io, db);
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`[INFO] Serveur démarré sur le port ${PORT}`);
    console.log("[INFO] Appels disponibles sur /calls");
    console.log("[INFO] Présence et lectures disponibles sur /messaging");
  });
}

server.on("error", (error) => {
  console.error("[ERREUR] Démarrage du serveur :", error.message);
  process.exit(1);
});

startServer().catch((error) => {
  console.error("[ERREUR] Démarrage impossible :", error.message);
  process.exit(1);
});