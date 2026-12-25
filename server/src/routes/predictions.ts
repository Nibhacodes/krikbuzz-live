import { Router, Request, Response } from "express";
import { z } from "zod";
import { pool } from "../db.js";
import { Bucket, getBucketForRuns } from "../cricket/engine.js";
import { requireAuth, AuthRequest } from "../middleware/auth.js";
import { broadcastToMatch } from "../ws/hub.js";

const router = Router();

const BUCKET_ORDER: Bucket[] = ["0-5", "6-10", "11+"];

// Exact match -> 10 pts, side wala bucket -> 3 pts, door wala -> 0 pts
export function calculatePredictionPoints(predicted: Bucket, actual: Bucket): number {
  if (predicted === actual) return 10;
  const diff = Math.abs(BUCKET_ORDER.indexOf(predicted) - BUCKET_ORDER.indexOf(actual));
  return diff === 1 ? 3 : 0;
}

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(50),
  bucket: z.enum(["0-5", "6-10", "11+"]),
});

export async function getLeaderboardData(matchId: string) {
  const result = await pool.query(
    `SELECT
       u.id AS "userId",
       u.name,
       COALESCE(SUM(p.points), 0)::int AS points,
       COUNT(p.id)::int AS "predictionsCount",
       COUNT(*) FILTER (WHERE p.scored = TRUE)::int AS "scoredCount",
       COUNT(*) FILTER (WHERE p.scored = TRUE AND p.points = 10)::int AS "correctCount"
     FROM predictions p
     JOIN users u ON u.id = p.user_id
     WHERE p.match_id = $1
     GROUP BY u.id, u.name
     ORDER BY points DESC, "correctCount" DESC, "predictionsCount" ASC, u.name ASC
     LIMIT 50`,
    [matchId]
  );

  return result.rows.map((row, idx) => {
    const scoredCount = row.scoredCount as number;
    const correctCount = row.correctCount as number;
    const accuracy = scoredCount > 0 ? Math.round((correctCount / scoredCount) * 100) : 0;
    return {
      rank: idx + 1,
      userId: row.userId as number,
      name: row.name as string,
      points: row.points as number,
      predictionsCount: row.predictionsCount as number,
      scoredCount,
      correctCount,
      accuracy,
    };
  });
}

// Called automatically when the 6th legal ball of an over finishes!
export async function scoreOverPredictions(
  matchId: string,
  cycle: number,
  innings: number,
  overNum: number,
  overRuns: number
) {
  const actualBucket = getBucketForRuns(overRuns);

  const pendingRes = await pool.query(
    `SELECT id, user_id, bucket FROM predictions
     WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_num = $4 AND scored = FALSE`,
    [matchId, cycle, innings, overNum]
  );

  for (const pred of pendingRes.rows) {
    const pts = calculatePredictionPoints(pred.bucket as Bucket, actualBucket);
    await pool.query(
      `UPDATE predictions SET points = $1, scored = TRUE WHERE id = $2`,
      [pts, pred.id]
    );
  }

  // Push fresh leaderboard to every connected fan in realtime
  const leaderboard = await getLeaderboardData(matchId);
  broadcastToMatch(matchId, {
    type: "leaderboard",
    matchId,
    innings,
    over: overNum,
    actualRuns: overRuns,
    actualBucket,
    leaderboard,
  });
}

// Required Contract: POST /api/matches/:id/predictions { innings, over, bucket }
router.post("/:id/predictions", requireAuth, async (req: AuthRequest, res: Response) => {
  const parsed = predictionSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid prediction input" });
    return;
  }

  const matchId = req.params.id;
  const userId = req.user!.id;
  const { innings, over, bucket } = parsed.data;

  try {
    const matchRes = await pool.query(
      `SELECT id, overs_limit, current_innings, cycle FROM matches WHERE id = $1`,
      [matchId]
    );
    const match = matchRes.rows[0];
    if (!match) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    if (over > match.overs_limit) {
      res.status(400).json({ error: `Over must be between 1 and ${match.overs_limit}` });
      return;
    }

    // Reject if innings already ended
    if (innings < match.current_innings) {
      res.status(409).json({ error: "Prediction locked: innings already finished" });
      return;
    }

    // Lock check: if even 1 ball of this over has been bowled -> reject!
    const startedRes = await pool.query(
      `SELECT 1 FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3 AND over_num = $4
       LIMIT 1`,
      [matchId, match.cycle, innings, over]
    );
    if ((startedRes.rowCount ?? 0) > 0) {
      res.status(409).json({ error: "Prediction locked: over has already started" });
      return;
    }

    const insertRes = await pool.query(
      `INSERT INTO predictions (user_id, match_id, cycle, innings, over_num, bucket)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, match_id, cycle, innings, over_num AS over, bucket, points, scored, created_at`,
      [userId, matchId, match.cycle, innings, over, bucket]
    );

    res.status(201).json({ prediction: insertRes.rows[0] });
  } catch (err: any) {
    if (err.code === "23505") {
      res.status(409).json({ error: "You have already predicted this over" });
      return;
    }
    console.error("POST /predictions error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Helper for UI: GET /api/matches/:id/predictions/me
router.get("/:id/predictions/me", requireAuth, async (req: AuthRequest, res: Response) => {
  const matchId = req.params.id;
  const userId = req.user!.id;

  try {
    const matchRes = await pool.query(`SELECT cycle FROM matches WHERE id = $1`, [matchId]);
    if (matchRes.rowCount === 0) {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    const cycle = matchRes.rows[0].cycle;

    const result = await pool.query(
      `SELECT
         p.id,
         p.innings,
         p.over_num AS over,
         p.bucket,
         p.points,
         p.scored,
         p.created_at,
         CASE
           WHEN p.scored = TRUE THEN (
             SELECT COALESCE(SUM(b.runs + b.extras), 0)::int
             FROM balls b
             WHERE b.match_id = p.match_id
               AND b.cycle = p.cycle
               AND b.innings = p.innings
               AND b.over_num = p.over_num
           )
           ELSE NULL
         END AS "actualRuns"
       FROM predictions p
       WHERE p.match_id = $1 AND p.user_id = $2 AND p.cycle = $3
       ORDER BY p.innings ASC, p.over_num ASC`,
      [matchId, userId, cycle]
    );

    const predictions = result.rows.map((row) => ({
      ...row,
      actualBucket:
        row.actualRuns !== null && row.actualRuns !== undefined
          ? getBucketForRuns(Number(row.actualRuns))
          : null,
    }));

    res.json({ predictions });
  } catch (err) {
    console.error("GET /predictions/me error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// Required Contract: GET /api/matches/:id/leaderboard
router.get("/:id/leaderboard", async (req: Request, res: Response) => {
  const matchId = req.params.id;
  try {
    const exists = await pool.query(`SELECT 1 FROM matches WHERE id = $1`, [matchId]);
    if (exists.rowCount === 0) {
      res.status(404).json({ error: "Match not found" });
      return;
    }

    const leaderboard = await getLeaderboardData(matchId);
    res.json({ matchId, leaderboard });
  } catch (err) {
    console.error("GET /leaderboard error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;