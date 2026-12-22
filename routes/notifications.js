const express = require("express");
const router = express.Router();
const db = require("../db");


// GET: Récupérer les notifications d’un utilisateur
function viewerOf(req) {
  const raw = (req.header("Authorization") || "").replace(/^Bearer\s+/i, "");
  try {
    return Number(require("jsonwebtoken").verify(raw, process.env.JWT_SECRET)?.id) || null;
  } catch {
    return null;
  }
}

 router.get("/:userId", async (req, res) => {
  // Chacun ne lit que ses propres notifications
  const viewer = viewerOf(req);
  if (!viewer || viewer !== Number(req.params.userId)) {
    return res.status(401).json({ message: "Reconnecte-toi." });
  }
  try {
    const notifications = await db("notifications as n")
      .leftJoin("users as actor", "actor.id", "n.actor_id")
      .select(
        "n.*",
        "actor.username as actor_username",
        "actor.profilePicture as actor_photo"
      )
      .where("n.user_id", req.params.userId)
      .orderBy("n.created_at", "desc")
      .orderBy("n.id", "desc")
      .limit(100);

    // Retrouver les conversations des anciens messages :
    // leurs notifications ne contiennent pas forcément conversation_id.
    const messageIds = notifications
      .filter((n) => n.type === "message" && n.entity_id)
      .map((n) => n.entity_id);

    const messages = messageIds.length
      ? await db("messages")
          .whereIn("id", messageIds)
          .select("id", "conversation_id", "group_id")
      : [];

    const messageById = new Map(
      messages.map((message) => [String(message.id), message])
    );

    const result = notifications.map((n) => {
      const metadata = n.metadata || {};
      let target = null;

      if (n.type === "message") {
        const message = messageById.get(String(n.entity_id));
        const groupId = message?.group_id;
        const conversationId =
          message?.conversation_id || metadata.conversation_id;

        target = groupId
          ? `/chat/group/${groupId}`
          : conversationId
            ? `/chat/${conversationId}`
            : "/conversations";
      } else if (
        [
          "like_publication",
          "comment_publication",
          "photo_piece",
          "like_comment",
          "react_comment",
          "reply_comment",
          "retweet_publication",
          "mention",
        ].includes(n.type)
      ) {
        const publicationId =
          metadata.publication_id ||
          (n.entity_type === "publication" ? n.entity_id : null);

        // Mention : on ouvre directement la publication (lien unique)
        target = publicationId
          ? n.type === "mention"
            ? `/p/${require("./share").linkFor("p", publicationId).code}`
            : `/publication?post=${publicationId}`
          : "/publication";
      } else if (
        ["like_story", "comment_story"].includes(n.type)
      ) {
        target = n.entity_id ? `/story/${n.entity_id}` : "/publication";
      }

      if (n.type === "referral_join") target = "/invite";
      if (n.type === "group_join_request" || n.type === "group_join_accepted" || n.type === "group_role") target = `/chat/group/${metadata.group_id}`;
      if (n.type === "scheduled_failed") target = "/programmes";
      if (n.type === "wallet_credit" || n.type === "premium_expired") target = "/premium";
      if (n.type === "digest") target = metadata.near ? "/pres-de-moi" : "/notifications";

      if (n.type === "friend_story") target = n.entity_id ? `/story/${n.entity_id}` : "/publication";
      if (n.type === "friend_moment") target = "/moment";
      if (n.type === "friend_back") target = `/profile/${n.actor_id}`;
      if (n.type === "admin") target = metadata.link || "/";

      if (n.type === "live") {
        target = metadata.live_id ? `/lives/${metadata.live_id}` : "/lives";
      }

      return { ...n, target };
    });

    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch (error) {
    console.error("[NOTIFICATIONS] Chargement :", error);
    res.status(500).json({
      message: "Impossible de charger les notifications.",
    });
  }
});
// ✅ PUT: Marquer une notification comme lue
router.put("/:id/read", async (req, res) => {
  try {
    const { id } = req.params;

    const viewer = viewerOf(req);
    if (!viewer) return res.status(401).json({ message: "Reconnecte-toi." });
    const updated = await db('notifications')
      .where({ id, user_id: viewer })
      .update({ is_read: true });


    if (updated === 0) {
      return res.status(404).json({ message: "Notification non trouvée" });
    }

    res.status(200).json({ message: "Notification marquée comme lue" });
  } catch (error) {
    console.error("Erreur mise à jour notification :", error);
    res.status(500).json({ error: "Erreur serveur" });
  }
});




module.exports = router;
