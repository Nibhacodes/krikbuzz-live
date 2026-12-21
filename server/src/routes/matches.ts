import { Router, Request, Response } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { getMatchSnapshot, simulateNextBall } from "../cricket/simulator.js";
import { requireAuth, requireAdmin, AuthRequest } from "../middleware/auth.js";

const router = Router();

const simulateSchema = z.object({
  runs: z.number().int().min(0).max(6).optional(),
  isWicket: z.boolean().optional(),
  extraType: z.enum(["wd", "nb"]).nullable().optional(),
  wicketType: z.string().trim().max(40).nullable().optional(),
});

// GET /api/matches
router.get("/", async (_req: Request, res: Response) => {
  try {
    const result = await pool.query(`SELECT id FROM matches ORDER BY created_at ASC`);
    const matches = [];

    for (const row of result.rows) {
      const snap = await getMatchSnapshot(row.id as string);
      if (snap) {
        matches.push({
          ...snap.match,
          lastSeq: snap.lastSeq,
          scoreboard: snap.scoreboard,
        });
      }
    }

    res.json({ matches });
  } catch (err) {
    console.error("GET /api/matches error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/matches/:id (full scoreboard + innings stats)
router.get("/:id", async (req: Request, res: Response) => {
  try {
    const snap = await getMatchSnapshot(req.params.id);
    if (!snap) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    res.json(snap);
  } catch (err) {
    console.error("GET /api/matches/:id error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Required Contract: GET /api/matches/:id/balls?since=<seq> -> { "balls": [...] }
router.get("/:id/balls", async (req: Request, res: Response) => {
  const matchId = req.params.id;
  const rawSince = req.query.since;
  const parsedSince = rawSince === undefined ? 0 : Number(rawSince);

  if (!Number.isFinite(parsedSince) || parsedSince < 0) {
    res.status(400).json({ error: "'since' must be a non-negative integer" });
    return;
  }
  const since = Math.floor(parsedSince);

  try {
    const exists = await pool.query(`SELECT 1 FROM matches WHERE id = $1`, [matchId]);
    if (exists.rowCount === 0) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    const result = await pool.query(
      `SELECT * FROM balls
       WHERE match_id = $1 AND seq > $2
       ORDER BY seq ASC`,
      [matchId, since]
    );

    res.json({ balls: result.rows });
  } catch (err) {
    console.error("GET /balls error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Required Contract: POST /api/matches/:id/simulate (admin only)
router.post(
  "/:id/simulate",
  requireAuth,
  requireAdmin,
  async (req: AuthRequest, res: Response) => {
    const parsed = simulateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid ball override" });
      return;
    }

    try {
      const { ball, snapshot } = await simulateNextBall(req.params.id, parsed.data);
      res.status(200).json({
        type: "ball",
        seq: ball.seq,
        ball,
        scoreboard: snapshot.scoreboard,
      });
    } catch (err: any) {
      if (err.message === "MATCH_NOT_FOUND") {
        res.status(404).json({ error: "Match not found" });
        return;
      }
      console.error("POST /simulate error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  }
);

export default router;