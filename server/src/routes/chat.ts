import { Router, Request, Response } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { requireAuth, AuthRequest } from "../middleware/auth.js";
import { moderateChatMessage } from "../ai/llm.js";
import { broadcastToMatch } from "../ws/hub.js";

const router = Router();

const chatSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, "Message cannot be empty")
    .max(400, "Message too long (max 400 chars)"),
});

// Sliding-window rate limiter: max 5 messages per 10 seconds per user
const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 10_000;
const EDIT_DELETE_WINDOW_MS = 2 * 60 * 1000; // 2 minutes for fans
const userTimestamps = new Map<number, number[]>();

function isRateLimited(userId: number): boolean {
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const recent = (userTimestamps.get(userId) || []).filter((ts) => ts > windowStart);

  if (recent.length >= RATE_LIMIT_MAX) {
    userTimestamps.set(userId, recent);
    return true;
  }

  recent.push(now);
  userTimestamps.set(userId, recent);
  return false;
}

// GET /api/matches/:id/chat (last 50 messages for UI)
router.get("/:id/chat", async (req: Request, res: Response) => {
  const matchId = req.params.id;
  try {
    const exists = await pool.query(`SELECT 1 FROM matches WHERE id = $1`, [matchId]);
    if (exists.rowCount === 0) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    const result = await pool.query(
      `SELECT * FROM (
         SELECT id, match_id, user_id, user_name, text, created_at
         FROM chat_messages
         WHERE match_id = $1
         ORDER BY created_at DESC
         LIMIT 50
       ) recent
       ORDER BY created_at ASC`,
      [matchId]
    );

    res.json({ messages: result.rows });
  } catch (err) {
    console.error("GET /chat error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Required Contract: POST /api/matches/:id/chat { text }
router.post("/:id/chat", requireAuth, async (req: AuthRequest, res: Response) => {
  // 1. Validate text
  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid message" });
    return;
  }

  const matchId = req.params.id;
  const user = req.user!;
  const text = parsed.data.text;

  try {
    // 2. Check match exists
    const exists = await pool.query(`SELECT 1 FROM matches WHERE id = $1`, [matchId]);
    if (exists.rowCount === 0) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    // 3. Rate limit check FIRST (protects our AI quota from spam!)
    if (isRateLimited(user.id)) {
      res.status(429).json({ error: "Too many messages. Limit is 5 messages per 10 seconds." });
      return;
    }

    // 4. AI moderation check -> HTTP 422 if abusive
    const moderation = await moderateChatMessage(text);
    if (moderation.abusive) {
      res.status(422).json({
        error: "Message blocked by moderation",
        reason: moderation.reason,
        source: moderation.source,
      });
      return;
    }

    // 5. Save message in DB
    const insertRes = await pool.query(
      `INSERT INTO chat_messages (match_id, user_id, user_name, text)
       VALUES ($1, $2, $3, $4)
       RETURNING id, match_id, user_id, user_name, text, created_at`,
      [matchId, user.id, user.name, text]
    );
    const message = insertRes.rows[0];

    // 6. Broadcast live to all connected fans of this match
    broadcastToMatch(matchId, {
      type: "chat",
      matchId,
      message,
    });

    res.status(201).json({ message });
  } catch (err) {
    console.error("POST /chat error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// PATCH /api/matches/:id/chat/:messageId (owner within 2m or admin, re-runs rate limit & AI moderation!)
router.patch("/:id/chat/:messageId", requireAuth, async (req: AuthRequest, res: Response) => {
  const matchId = req.params.id;
  const messageId = Number(req.params.messageId);
  if (!Number.isInteger(messageId) || messageId <= 0) {
    res.status(400).json({ error: "Invalid message id" });
    return;
  }

  const parsed = chatSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid message" });
    return;
  }

  const user = req.user!;
  const text = parsed.data.text;

  try {
    const existingRes = await pool.query(
      `SELECT id, user_id, created_at FROM chat_messages WHERE id = $1 AND match_id = $2`,
      [messageId, matchId]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      res.status(404).json({ error: "Message not found" });
      return;
    }

    if (existing.user_id !== user.id && user.role !== "admin") {
      res.status(403).json({ error: "Forbidden: you can only edit your own messages" });
      return;
    }

    if (
      user.role !== "admin" &&
      Date.now() - new Date(existing.created_at).getTime() > EDIT_DELETE_WINDOW_MS
    ) {
      res.status(403).json({ error: "Edit window expired (2-minute limit)" });
      return;
    }

    if (isRateLimited(user.id)) {
      res.status(429).json({ error: "Too many messages. Limit is 5 messages per 10 seconds." });
      return;
    }

    // SECURITY: Re-run AI moderation so edited text cannot bypass moderation!
    const moderation = await moderateChatMessage(text);
    if (moderation.abusive) {
      res.status(422).json({
        error: "Edited message blocked by moderation",
        reason: moderation.reason,
        source: moderation.source,
      });
      return;
    }

    const updateRes = await pool.query(
      `UPDATE chat_messages
       SET text = $1
       WHERE id = $2 AND match_id = $3
       RETURNING id, match_id, user_id, user_name, text, created_at`,
      [text, messageId, matchId]
    );
    const message = updateRes.rows[0];

    broadcastToMatch(matchId, {
      type: "chat_updated",
      matchId,
      message,
    });

    res.status(200).json({ message });
  } catch (err) {
    console.error("PATCH /chat error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// DELETE /api/matches/:id/chat/:messageId (owner within 2m or admin)
router.delete("/:id/chat/:messageId", requireAuth, async (req: AuthRequest, res: Response) => {
  const matchId = req.params.id;
  const messageId = Number(req.params.messageId);
  if (!Number.isInteger(messageId) || messageId <= 0) {
    res.status(400).json({ error: "Invalid message id" });
    return;
  }

  const user = req.user!;

  try {
    const existingRes = await pool.query(
      `SELECT id, user_id, created_at FROM chat_messages WHERE id = $1 AND match_id = $2`,
      [messageId, matchId]
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      res.status(404).json({ error: "Message not found" });
      return;
    }

    if (existing.user_id !== user.id && user.role !== "admin") {
      res.status(403).json({ error: "Forbidden: you can only delete your own messages" });
      return;
    }

    if (
      user.role !== "admin" &&
      Date.now() - new Date(existing.created_at).getTime() > EDIT_DELETE_WINDOW_MS
    ) {
      res.status(403).json({ error: "Delete window expired (2-minute limit)" });
      return;
    }

    await pool.query(`DELETE FROM chat_messages WHERE id = $1 AND match_id = $2`, [
      messageId,
      matchId,
    ]);

    broadcastToMatch(matchId, {
      type: "chat_deleted",
      matchId,
      messageId,
    });

    res.status(200).json({ deleted: true, messageId });
  } catch (err) {
    console.error("DELETE /chat error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;