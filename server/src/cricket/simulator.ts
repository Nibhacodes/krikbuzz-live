import { pool } from "../db.js";
import {
  BallOverride,
  BallRow,
  computeInningsSummary,
  generateDelivery,
  getPlayers,
  InningsSummary,
} from "./engine.js";

export interface MatchRow {
  id: string;
  title: string;
  team_a: string;
  team_b: string;
  overs_limit: number;
  status: string;
  current_innings: number;
  cycle: number;
  created_at?: string | Date;
}

export interface MatchSnapshot {
  match: MatchRow;
  lastSeq: number;
  scoreboard: {
    cycle: number;
    innings: number;
    battingTeam: string;
    bowlingTeam: string;
    runs: number;
    wickets: number;
    legalBalls: number;
    overs: string;
    runRate: number;
    target: number | null;
    oversLimit: number;
  };
  innings1: InningsSummary;
  innings2: InningsSummary;
}

export interface SimulatorHooks {
  onBall?: (ball: BallRow, snapshot: MatchSnapshot) => void;
  onOverComplete?: (
    matchId: string,
    cycle: number,
    innings: number,
    overNum: number,
    overRuns: number
  ) => Promise<void> | void;
  onInningsComplete?: (
    matchId: string,
    cycle: number,
    innings: number,
    snapshot: MatchSnapshot
  ) => Promise<void> | void;
}

let hooks: SimulatorHooks = {};

export function registerSimulatorHooks(newHooks: SimulatorHooks) {
  hooks = { ...hooks, ...newHooks };
}

// Per-match queue prevents two balls from ever colliding on the same seq
const matchLocks = new Map<string, Promise<unknown>>();

function withMatchLock<T>(matchId: string, fn: () => Promise<T>): Promise<T> {
  const previous = matchLocks.get(matchId) || Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  matchLocks.set(matchId, next);
  return next;
}

export async function getMatchSnapshot(matchId: string): Promise<MatchSnapshot | null> {
  const matchRes = await pool.query(`SELECT * FROM matches WHERE id = $1`, [matchId]);
  const match = matchRes.rows[0] as MatchRow | undefined;
  if (!match) return null;

  const seqRes = await pool.query(
    `SELECT COALESCE(MAX(seq), 0) AS last_seq FROM balls WHERE match_id = $1`,
    [matchId]
  );
  const lastSeq = Number(seqRes.rows[0]?.last_seq || 0);

  const cycleBallsRes = await pool.query(
    `SELECT * FROM balls WHERE match_id = $1 AND cycle = $2 ORDER BY seq ASC`,
    [matchId, match.cycle]
  );
  const cycleBalls = cycleBallsRes.rows as BallRow[];

  const innings1 = computeInningsSummary(cycleBalls, 1, match.team_a, match.team_b);
  const innings2 = computeInningsSummary(cycleBalls, 2, match.team_b, match.team_a);

  const active = match.current_innings === 1 ? innings1 : innings2;
  const target = match.current_innings === 2 ? innings1.runs + 1 : null;

  return {
    match,
    lastSeq,
    scoreboard: {
      cycle: match.cycle,
      innings: match.current_innings,
      battingTeam: active.battingTeam,
      bowlingTeam: active.bowlingTeam,
      runs: active.runs,
      wickets: active.wickets,
      legalBalls: active.legalBalls,
      overs: active.overs,
      runRate: active.runRate,
      target,
      oversLimit: match.overs_limit,
    },
    innings1,
    innings2,
  };
}

export async function simulateNextBall(
  matchId: string,
  override?: BallOverride
): Promise<{ ball: BallRow; snapshot: MatchSnapshot }> {
  return withMatchLock(matchId, async () => {
    const matchRes = await pool.query(`SELECT * FROM matches WHERE id = $1`, [matchId]);
    const match = matchRes.rows[0] as MatchRow | undefined;
    if (!match) {
      throw new Error("MATCH_NOT_FOUND");
    }

    const cycle = match.cycle;
    const innings = match.current_innings;

    // Monotonically increasing seq (never resets on demo loop!)
    const seqRes = await pool.query(
      `SELECT COALESCE(MAX(seq), 0) AS last_seq FROM balls WHERE match_id = $1`,
      [matchId]
    );
    const nextSeq = Number(seqRes.rows[0]?.last_seq || 0) + 1;

    // Balls in current cycle + current innings
    const ballsRes = await pool.query(
      `SELECT * FROM balls
       WHERE match_id = $1 AND cycle = $2 AND innings = $3
       ORDER BY seq ASC`,
      [matchId, cycle, innings]
    );
    const innBalls = ballsRes.rows as BallRow[];

    const legalBallsBefore = innBalls.filter((b) => b.is_legal).length;
    const wicketsBefore = innBalls.filter((b) => b.is_wicket).length;

    const overNum = Math.floor(legalBallsBefore / 6) + 1;
    const ballInOver = (legalBallsBefore % 6) + 1;

    const battingTeam = innings === 1 ? match.team_a : match.team_b;
    const bowlingTeam = innings === 1 ? match.team_b : match.team_a;
    const batters = getPlayers(battingTeam, innings === 1 ? "A" : "B");
    const bowlers = getPlayers(bowlingTeam, innings === 1 ? "B" : "A");

    const batsman = batters[wicketsBefore % batters.length];
    const specialistBowlers = [...bowlers].reverse();
const bowler = specialistBowlers[(overNum - 1) % specialistBowlers.length];

    const delivery = generateDelivery(override);

    const insertRes = await pool.query(
      `INSERT INTO balls (
        match_id, seq, cycle, innings, over_num, ball_in_over,
        batsman, bowler, runs, extras, extra_type,
        is_legal, is_wicket, wicket_type
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      RETURNING *`,
      [
        matchId,
        nextSeq,
        cycle,
        innings,
        overNum,
        ballInOver,
        batsman,
        bowler,
        delivery.runs,
        delivery.extras,
        delivery.extraType,
        delivery.isLegal,
        delivery.isWicket,
        delivery.wicketType,
      ]
    );
    const ball = insertRes.rows[0] as BallRow;

    const legalBallsAfter = legalBallsBefore + (delivery.isLegal ? 1 : 0);
    const wicketsAfter = wicketsBefore + (delivery.isWicket ? 1 : 0);
    const maxWickets = batters.length - 1;
    const maxLegalBalls = match.overs_limit * 6;

    // Build snapshot BEFORE transitioning cycle/innings so scoreboard reflects this ball accurately
    const snapshotAfterBall = await getMatchSnapshot(matchId);
    if (!snapshotAfterBall) {
      throw new Error("MATCH_NOT_FOUND");
    }

    // Broadcast ball immediately (never wait for AI commentary!)
    hooks.onBall?.(ball, snapshotAfterBall);

    // Trigger over completion (used in Step 4 for auto-scoring predictions)
    const overCompleted = delivery.isLegal && ballInOver === 6;
    if (overCompleted) {
      const overRuns =
        [...innBalls, ball]
          .filter((b) => b.over_num === overNum)
          .reduce((sum, b) => sum + b.runs + b.extras, 0);
      await hooks.onOverComplete?.(matchId, cycle, innings, overNum, overRuns);
    }

    // Check if innings ended (overs done, all out, or 2nd innings target chased)
    const targetChased =
      innings === 2 &&
      snapshotAfterBall.scoreboard.target !== null &&
      snapshotAfterBall.scoreboard.runs >= snapshotAfterBall.scoreboard.target;

    const inningsEnded =
      legalBallsAfter >= maxLegalBalls || wicketsAfter >= maxWickets || targetChased;

    if (inningsEnded) {
      // Trigger innings summary (G2 in Step 6)
      Promise.resolve(
        hooks.onInningsComplete?.(matchId, cycle, innings, snapshotAfterBall)
      ).catch((err) => console.error("onInningsComplete error:", err));

      if (innings === 1) {
        await pool.query(`UPDATE matches SET current_innings = 2 WHERE id = $1`, [matchId]);
      } else if (matchId === "demo") {
        // Loop forever: fresh match cycle, while seq keeps increasing!
        await pool.query(
          `UPDATE matches SET current_innings = 1, cycle = cycle + 1, status = 'live' WHERE id = $1`,
          [matchId]
        );
      } else {
        await pool.query(`UPDATE matches SET status = 'completed' WHERE id = $1`, [matchId]);
        // Keep Neon DB lean through Jan 31: keep latest 2 cycles (MAX(seq) stays monotonic!)
        await pool.query(
          `DELETE FROM balls WHERE match_id = $1 AND cycle < $2`,
          [matchId, cycle - 1]
        );
      }
    }

    return { ball, snapshot: snapshotAfterBall };
  });
}

let demoTimer: NodeJS.Timeout | null = null;

export function startDemoSimulator(intervalMs = 2500) {
  if (demoTimer) return;
  console.log(`🏏 Demo ball simulator started (every ${intervalMs}ms)`);

  demoTimer = setInterval(() => {
    simulateNextBall("demo").catch((err) => {
      console.error("Demo simulator error:", err.message || err);
    });
  }, intervalMs);
}