import { pool } from "../db.js";
import type { BallRow, InningsSummary } from "../cricket/engine.js";
import { getMatchSnapshot, type MatchSnapshot } from "../cricket/simulator.js";
import { broadcastToMatch } from "../ws/hub.js";
import { callLLM } from "./llm.js";

export interface StoredSummary {
  matchId: string;
  cycle: number;
  innings: number;
  battingTeam: string;
  score: string;
  overs: string;
  highlights: string[];
  createdAt: string;
}

// Keep latest innings summaries per match (for G2 UI display)
const latestSummaries = new Map<string, StoredSummary[]>();

export function getMatchSummaries(matchId: string): StoredSummary[] {
  return latestSummaries.get(matchId) || [];
}

// Build exact, verified JSON facts strictly from DB calculations (NEVER raw guesswork!)
function buildVerifiedFacts(snapshot: MatchSnapshot, recentBalls: BallRow[]) {
  const summarizeInnings = (inn: InningsSummary) => ({
    innings: inn.innings,
    battingTeam: inn.battingTeam,
    bowlingTeam: inn.bowlingTeam,
    runs: inn.runs,
    wickets: inn.wickets,
    overs: inn.overs,
    runRate: inn.runRate,
    extras: inn.extras,
    overTotals: inn.overTotals,
    batters: inn.batters,
    bowlers: inn.bowlers,
    fallOfWickets: inn.fallOfWickets,
  });

  const allBatters = [...snapshot.innings1.batters, ...snapshot.innings2.batters];
  const topScorer =
    allBatters.length > 0
      ? allBatters.reduce((best, b) => (b.runs > best.runs ? b : best), allBatters[0])
      : null;

  const allBowlers = [...snapshot.innings1.bowlers, ...snapshot.innings2.bowlers];
  const topWicketTaker =
    allBowlers.length > 0
      ? allBowlers.reduce((best, b) =>
          b.wickets > best.wickets || (b.wickets === best.wickets && b.runs < best.runs) ? b : best
        , allBowlers[0])
      : null;

  return {
    matchTitle: snapshot.match.title,
    teams: [snapshot.match.team_a, snapshot.match.team_b],
    oversLimit: snapshot.match.overs_limit,
    currentScoreboard: snapshot.scoreboard,
    topScorer,
    topWicketTaker,
    innings1: summarizeInnings(snapshot.innings1),
    innings2: summarizeInnings(snapshot.innings2),
    last6Balls: recentBalls.slice(-6).map((b) => ({
      seq: b.seq,
      innings: b.innings,
      over: `${b.over_num - 1}.${b.ball_in_over}`,
      batsman: b.batsman,
      bowler: b.bowler,
      runs: b.runs,
      extras: b.extras,
      extraType: b.extra_type,
      isWicket: b.is_wicket,
      wicketType: b.wicket_type,
    })),
  };
}

// Deterministic fallback commentary (strictly grounded in ball data only!)
function pickVariant(options: string[], seed: number): string {
  return options[Math.abs(seed) % options.length];
}

function fallbackCommentary(ball: BallRow): string {
  if (ball.is_wicket) {
    return pickVariant(
      [
        `WICKET! ${ball.bowler} removes ${ball.batsman} (${ball.wicket_type || "out"}) — massive breakthrough!`,
        `OUT! ${ball.batsman} has to walk back (${ball.wicket_type || "out"})! What a delivery by ${ball.bowler}!`,
        `STRIKE! ${ball.bowler} gets ${ball.batsman} (${ball.wicket_type || "out"}) — the crowd erupts!`,
      ],
      ball.seq
    );
  }
  if (ball.extra_type === "wd") {
    return pickVariant(
      [
        `Wide from ${ball.bowler} to ${ball.batsman}, 1 extra added — ball to be rebowled.`,
        `Strays down the leg side! Wide called against ${ball.bowler}, +1 to the total.`,
      ],
      ball.seq
    );
  }
  if (ball.extra_type === "nb") {
    return pickVariant(
      [
        `No-ball! ${ball.bowler} oversteps — extra run conceded to ${ball.batsman}.`,
        `Front-foot no-ball by ${ball.bowler}! Bonus run added to the batting side.`,
      ],
      ball.seq
    );
  }
  if (ball.runs === 6) {
    return pickVariant(
      [
        `MASSIVE SIX! ${ball.batsman} launches ${ball.bowler} clean over the ropes!`,
        `INTO THE STANDS! Huge maximum by ${ball.batsman} off ${ball.bowler}!`,
        `BOOM! ${ball.batsman} deposits ${ball.bowler} miles over long-on for SIX!`,
      ],
      ball.seq
    );
  }
  if (ball.runs === 4) {
    return pickVariant(
      [
        `FOUR! Crisp shot from ${ball.batsman} off ${ball.bowler} races to the boundary.`,
        `CLASSY! ${ball.batsman} threads the gap off ${ball.bowler} for a rattling FOUR.`,
        `SMASHED! No chance for the fielder — ${ball.batsman} bags a boundary off ${ball.bowler}!`,
      ],
      ball.seq
    );
  }
  if (ball.runs === 0) {
    return pickVariant(
      [
        `Dot ball! Tight line from ${ball.bowler} keeps ${ball.batsman} quiet.`,
        `No run. Solid length by ${ball.bowler}, defended back safely by ${ball.batsman}.`,
        `Play and a miss! Sharp delivery from ${ball.bowler} beats ${ball.batsman}.`,
      ],
      ball.seq
    );
  }
  return pickVariant(
    [
      `${ball.batsman} works ${ball.bowler} into the gap for ${ball.runs} run${ball.runs > 1 ? "s" : ""}.`,
      `Smart strike rotation — ${ball.batsman} picks up ${ball.runs} off ${ball.bowler}.`,
      `Good running between the wickets! ${ball.runs} run${ball.runs > 1 ? "s" : ""} added off ${ball.bowler}.`,
      `${ball.batsman} tucks ${ball.bowler} away cleanly for ${ball.runs}.`,
    ],
    ball.seq
  );
}
// M6(a): 1-line AI commentary per ball, NON-BLOCKING (runs in background!)
export function generateBallCommentaryAsync(ball: BallRow, snapshot: MatchSnapshot) {
  void (async () => {
    try {
      // Save free-tier quota: call LLM on big moments (wicket/4/6) + every 4th ball
      const isKeyMoment = ball.is_wicket || ball.runs >= 4 || ball.seq % 4 === 0;
      let commentary: string | null = null;

      if (isKeyMoment) {
        const ballFact = {
          batsman: ball.batsman,
          bowler: ball.bowler,
          runs: ball.runs,
          extras: ball.extras,
          extraType: ball.extra_type,
          isWicket: ball.is_wicket,
          wicketType: ball.wicket_type,
          scoreAfterBall: `${snapshot.scoreboard.runs}/${snapshot.scoreboard.wickets} (${snapshot.scoreboard.overs} ov)`,
        };

        commentary = await callLLM(
          "You are an energetic cricket commentator. Write EXACTLY ONE short, punchy commentary sentence (max 20 words) using ONLY the given ball JSON. Do not invent any extra stats, stadium names, or player history.",
          JSON.stringify(ballFact),
          { maxTokens: 55, temperature: 0.5, timeoutMs: 3500 }
        );
      }

      const finalLine = (commentary || fallbackCommentary(ball)).replace(/\s+/g, " ").trim();

      await pool.query(
        `UPDATE balls SET commentary = $1 WHERE match_id = $2 AND seq = $3`,
        [finalLine, ball.match_id, ball.seq]
      );

      broadcastToMatch(ball.match_id, {
        type: "commentary",
        matchId: ball.match_id,
        seq: ball.seq,
        commentary: finalLine,
      });
    } catch (err) {
      console.error("Commentary async error:", err);
    }
  })();
}

// Safe deterministic fallback if LLM is rate-limited / offline
function fallbackAnswer(question: string, facts: ReturnType<typeof buildVerifiedFacts>): string {
  const q = question.toLowerCase();

  // Check if asking about an unknown player/external cricket trivia not in our match
  const hasKnownPlayer = [
    ...facts.innings1.batters,
    ...facts.innings2.batters,
    ...facts.innings1.bowlers,
    ...facts.innings2.bowlers,
  ].some((p) => {
    const last = p.name.split(" ").pop()?.toLowerCase() || "";
    return last.length >= 3 && q.includes(last);
  });

  if (q.includes("last season") || q.includes("ipl 20") || q.includes("world cup") || q.includes("weather") || q.includes("umpire") || q.includes("stadium") || q.includes("pitch") || q.includes("toss") || q.includes("orange cap") || q.includes("purple cap")) {
    return "I cannot answer that from the current match data.";
  }

  if (q.includes("top scorer") || q.includes("most runs") || q.includes("highest scorer") || q.includes("leading run")) {
    if (!facts.topScorer) return "No batting stats are available yet in the current match cycle.";
    return `${facts.topScorer.name} is the top scorer with ${facts.topScorer.runs} runs off ${facts.topScorer.balls} balls (SR ${facts.topScorer.strikeRate}).`;
  }

  if (q.includes("wicket taker") || q.includes("most wickets") || q.includes("best bowler") || q.includes("top bowler")) {
    if (!facts.topWicketTaker) return "No bowling stats are available yet in the current match cycle.";
    return `${facts.topWicketTaker.name} leads the wickets with ${facts.topWicketTaker.wickets} wicket(s) for ${facts.topWicketTaker.runs} runs in ${facts.topWicketTaker.overs} overs.`;
  }

  if (q.includes("run rate") || q.includes("rr")) {
    return `Current run rate for ${facts.currentScoreboard.battingTeam} is ${facts.currentScoreboard.runRate} (${facts.currentScoreboard.runs}/${facts.currentScoreboard.wickets} in ${facts.currentScoreboard.overs} overs).`;
  }

  if (q.includes("score") || q.includes("status") || q.includes("winning") || q.includes("target")) {
    const sb = facts.currentScoreboard;
    const targetText = sb.target ? ` Target is ${sb.target}.` : "";
    return `${sb.battingTeam} are ${sb.runs}/${sb.wickets} in ${sb.overs} overs (RR ${sb.runRate}).${targetText}`;
  }

  if (q.includes("last over") || q.includes("over")) {
    const currentInn = facts.currentScoreboard.innings === 1 ? facts.innings1 : facts.innings2;
    const overs = Object.entries(currentInn.overTotals);
    if (overs.length === 0) return "No overs have been bowled yet.";
    const [ov, runs] = overs[overs.length - 1];
    return `Over ${ov} produced ${runs} run(s) for ${currentInn.battingTeam}.`;
  }

  if (hasKnownPlayer) {
    const matchBat = [...facts.innings1.batters, ...facts.innings2.batters].find((p) => {
      const last = p.name.split(" ").pop()?.toLowerCase() || "";
      return last.length >= 3 && q.includes(last);
    });
    if (matchBat) {
      return `${matchBat.name} has scored ${matchBat.runs} runs off ${matchBat.balls} balls (${matchBat.fours} fours, ${matchBat.sixes} sixes, SR ${matchBat.strikeRate}).`;
    }
  }

  return "I cannot answer that from the current match data.";
}

// M6(b): Grounded "Ask the match" — NEVER invents stats!
export async function answerMatchQuestion(matchId: string, question: string): Promise<string> {
  const snapshot = await getMatchSnapshot(matchId);
  if (!snapshot) throw new Error("MATCH_NOT_FOUND");

  const ballsRes = await pool.query(
    `SELECT * FROM balls
     WHERE match_id = $1 AND cycle = $2
     ORDER BY seq DESC
     LIMIT 6`,
    [matchId, snapshot.match.cycle]
  );
  const recentBalls = (ballsRes.rows as BallRow[]).reverse();
  const facts = buildVerifiedFacts(snapshot, recentBalls);

  const systemPrompt = `You are Krikbuzz Live AI analyst.
STRICT RULES:
1. Answer the user's question in 1-2 short sentences using ONLY the exact numbers, players, and facts in VERIFIED_STATS_JSON.
2. NEVER guess, estimate, or invent any number, player, stadium, toss result, weather, past season stat, or record not inside VERIFIED_STATS_JSON.
3. If the question asks for something NOT inside VERIFIED_STATS_JSON (or about a player who hasn't appeared in this match), reply EXACTLY: "I cannot answer that from the current match data."`;

  const llmAnswer = await callLLM(
    systemPrompt,
    `VERIFIED_STATS_JSON:\n${JSON.stringify(facts)}\n\nQUESTION: ${question}`,
    { maxTokens: 140, temperature: 0, timeoutMs: 5000 }
  );

  if (llmAnswer) {
    return llmAnswer.replace(/\s+/g, " ").trim();
  }

  return fallbackAnswer(question, facts);
}

// G2: AI Innings Summary with 3 grounded highlights when an innings ends!
export async function generateInningsSummary(
  matchId: string,
  cycle: number,
  innings: number,
  snapshot: MatchSnapshot
) {
  const inn = innings === 1 ? snapshot.innings1 : snapshot.innings2;
  const topBat =
    inn.batters.length > 0
      ? inn.batters.reduce((best, b) => (b.runs > best.runs ? b : best), inn.batters[0])
      : null;
  const topBowl =
    inn.bowlers.length > 0
      ? inn.bowlers.reduce(
          (best, b) =>
            b.wickets > best.wickets || (b.wickets === best.wickets && b.runs < best.runs)
              ? b
              : best,
          inn.bowlers[0]
        )
      : null;

  const defaultHighlights = [
    `${inn.battingTeam} posted ${inn.runs}/${inn.wickets} in ${inn.overs} overs (RR ${inn.runRate}).`,
    topBat
      ? `${topBat.name} top-scored with ${topBat.runs} off ${topBat.balls} balls (${topBat.fours} fours, ${topBat.sixes} sixes).`
      : `Solid team effort by ${inn.battingTeam} with ${inn.extras} extras.`,
    topBowl
      ? `${topBowl.name} led the attack with ${topBowl.wickets}/${topBowl.runs} in ${topBowl.overs} overs.`
      : `${inn.bowlingTeam} kept things competitive throughout.`,
  ];

  let highlights = defaultHighlights;

  const llmReply = await callLLM(
    `Write EXACTLY 3 crisp cricket innings highlights as a JSON array of 3 short strings.
Use ONLY the exact numbers in the provided JSON. No markdown, raw JSON array only.`,
    JSON.stringify({
      battingTeam: inn.battingTeam,
      bowlingTeam: inn.bowlingTeam,
      runs: inn.runs,
      wickets: inn.wickets,
      overs: inn.overs,
      runRate: inn.runRate,
      extras: inn.extras,
      topBatter: topBat,
      topBowler: topBowl,
    }),
    { maxTokens: 160, temperature: 0.2, timeoutMs: 4500 }
  );

  if (llmReply) {
    try {
      const cleaned = llmReply.replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed) && parsed.length === 3 && parsed.every((s) => typeof s === "string")) {
        highlights = parsed;
      }
    } catch {
      // Keep default grounded highlights
    }
  }

  const summary: StoredSummary = {
    matchId,
    cycle,
    innings,
    battingTeam: inn.battingTeam,
    score: `${inn.runs}/${inn.wickets}`,
    overs: inn.overs,
    highlights,
    createdAt: new Date().toISOString(),
  };

  const existing = latestSummaries.get(matchId) || [];
  latestSummaries.set(matchId, [summary, ...existing].slice(0, 4));

  broadcastToMatch(matchId, {
    type: "innings_summary",
    matchId,
    summary,
  });
}