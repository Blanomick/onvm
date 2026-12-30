// backend/sockets/webrtc.js
module.exports = function attachWebRTCSockets(io) {
  io.on("connection", (socket) => {
    // Rejoindre/Quittter une room de chat
    socket.on("chat:join", async ({ chatId, token } = {}) => {
      if (!chatId) return;
      const id = String(chatId);
      let userId = Number(socket.data?.userId) || null;
      const raw = token || socket.handshake?.auth?.token;
      if (raw && process.env.JWT_SECRET) {
        try { userId = Number(require("jsonwebtoken").verify(raw, process.env.JWT_SECRET)?.id) || userId; } catch { /* jeton invalide */ }
      }
      if (userId) socket.data.userId = userId;
      // Cercle : réservé à ses membres (un membre retiré n'entend plus rien)
      const group = /^group_(\d+)$/.exec(id);
      if (group) {
        if (!userId) return;
        try {
          const db = require("../db");
          const g = await db("groups").where({ id: Number(group[1]) }).first();
          const member = g && (Number(g.created_by) === userId
            || await db("group_members").where({ group_id: g.id, user_id: userId }).first());
          if (!member) return;
        } catch {
          return;
        }
      }
      socket.join(`chat:${id}`);
    });

    // « … est en train d'écrire » : relayé aux autres membres de la discussion
    socket.on("chat:typing", ({ chatId, userId, username, typing } = {}) => {
      if (!chatId || !userId) return;
      socket.to(`chat:${chatId}`).emit("chat:typing", {
        chatId: String(chatId),
        userId: Number(userId),
        username: String(username || "").slice(0, 60),
        typing: Boolean(typing),
      });
      // « écrit… » dans la liste des discussions
      const m = /^(group_)?(\d+)$/.exec(String(chatId));
      if (m) {
        require("../utils/chatGate").nudge(io, m[1] ? { groupId: Number(m[2]) } : { conversationId: Number(m[2]) },
          "inbox:typing", { username: String(username || "").slice(0, 60), typing: Boolean(typing) }, userId);
      }
    });
    socket.on("chat:leave", ({ chatId }) => socket.leave(`chat:${chatId}`));

    // Messages temps réel (texte / media / notes vocales)
    socket.on("chat:message", ({ chatId, message }) => {
      socket.to(`chat:${chatId}`).emit("chat:message", message);
    });

    // --- Signaling WebRTC ---
    socket.on("webrtc:incoming-call", ({ chatId, type, fromUser }) => {
      socket.to(`chat:${chatId}`).emit("webrtc:incoming-call", { fromUser, type });
    });

    socket.on("webrtc:offer", ({ chatId, sdp, type }) => {
      socket.to(`chat:${chatId}`).emit("webrtc:offer", { sdp, type });
    });

    socket.on("webrtc:answer", ({ chatId, sdp }) => {
      socket.to(`chat:${chatId}`).emit("webrtc:answer", { sdp });
    });

    socket.on("webrtc:ice-candidate", ({ chatId, candidate }) => {
      socket.to(`chat:${chatId}`).emit("webrtc:ice-candidate", { candidate });
    });

    socket.on("webrtc:end", ({ chatId }) => {
      socket.to(`chat:${chatId}`).emit("webrtc:end");
    });
  });
};
