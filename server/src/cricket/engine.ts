export type Bucket = "0-5" | "6-10" | "11+";

export interface BallRow {
  id?: number;
  match_id: string;
  seq: number;
  cycle: number;
  innings: number;
  over_num: number;
  ball_in_over: number;
  batsman: string;
  bowler: string;
  runs: number;
  extras: number;
  extra_type: string | null;
  is_legal: boolean;
  is_wicket: boolean;
  wicket_type: string | null;
  commentary: string | null;
  created_at?: string | Date;
}

export interface BallOverride {
  runs?: number;
  isWicket?: boolean;
  extraType?: "wd" | "nb" | null;
  wicketType?: string | null;
}

export interface BatterStats {
  name: string;
  runs: number;
  balls: number;
  fours: number;
  sixes: number;
  strikeRate: number;
  isOut: boolean;
}

export interface BowlerStats {
  name: string;
  legalBalls: number;
  overs: string;
  maidens: number;
  runs: number;
  wickets: number;
  economy: number;
}

export interface PartnershipStats {
  wicketNo: number;
  batter: string;
  runs: number;
  balls: number;
  isActive: boolean;
}

export interface InningsSummary {
  innings: number;
  battingTeam: string;
  bowlingTeam: string;
  runs: number;
  wickets: number;
  legalBalls: number;
  overs: string;
  runRate: number;
  extras: number;
  activeBatter: string | null;
  activeBowler: string | null;
  overTotals: Record<number, number>;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  partnerships: PartnershipStats[];
  fallOfWickets: { wicket: number; score: string; over: string; batsman: string }[];
}

export const TEAM_PLAYERS: Record<string, string[]> = {
  "Mumbai Strikers": [
    "R. Sharma",
    "I. Kishan",
    "S. Yadav",
    "T. Varma",
    "H. Pandya",
    "J. Bumrah",
    "T. Boult",
  ],
  "Bengaluru Royals": [
    "V. Kohli",
    "F. du Plessis",
    "R. Patidar",
    "G. Maxwell",
    "D. Karthik",
    "M. Siraj",
    "J. Hazlewood",
  ],
};

const DEFAULT_TEAM_A = ["Batter A1", "Batter A2", "Batter A3", "Batter A4", "Batter A5", "Batter A6"];
const DEFAULT_TEAM_B = ["Bowler B1", "Bowler B2", "Bowler B3", "Bowler B4", "Bowler B5", "Bowler B6"];

export function getPlayers(teamName: string, fallback: "A" | "B"): string[] {
  return TEAM_PLAYERS[teamName] || (fallback === "A" ? DEFAULT_TEAM_A : DEFAULT_TEAM_B);
}

// Legal balls only -> format e.g. 5 => "0.5", 6 => "1.0" (never "0.6")
export function formatOvers(legalBalls: number): string {
  const completedOvers = Math.floor(legalBalls / 6);
  const ballsInCurrent = legalBalls % 6;
  return `${completedOvers}.${ballsInCurrent}`;
}

export function calcRunRate(runs: number, legalBalls: number): number {
  if (legalBalls <= 0) return 0;
  return Number((runs / (legalBalls / 6)).toFixed(2));
}

export function getBucketForRuns(runs: number): Bucket {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

export function computeInningsSummary(
  balls: BallRow[],
  innings: number,
  battingTeam: string,
  bowlingTeam: string
): InningsSummary {
  const innBalls = balls.filter((b) => b.innings === innings);

  let runs = 0;
  let wickets = 0;
  let legalBalls = 0;
  let extras = 0;

  const overTotals: Record<number, number> = {};
  const batterMap = new Map<string, BatterStats>();
  const bowlerMap = new Map<string, BowlerStats>();
  const bowlerOverMap = new Map<string, { bowler: string; legalCount: number; runsConceded: number }>();
  const fallOfWickets: InningsSummary["fallOfWickets"] = [];
  const partnerships: PartnershipStats[] = [];

  let currentStand: PartnershipStats | null = null;

  for (const b of innBalls) {
    const ballTotal = b.runs + b.extras;
    runs += ballTotal;
    extras += b.extras;
    if (b.is_legal) legalBalls += 1;

    overTotals[b.over_num] = (overTotals[b.over_num] || 0) + ballTotal;

    // Track stand / partnership for this wicket
    if (!currentStand) {
      currentStand = {
        wicketNo: wickets + 1,
        batter: b.batsman,
        runs: 0,
        balls: 0,
        isActive: true,
      };
    }
    currentStand.runs += ballTotal;
    if (b.extra_type !== "wd") currentStand.balls += 1;

    // Batter stats
    const bat = batterMap.get(b.batsman) || {
      name: b.batsman,
      runs: 0,
      balls: 0,
      fours: 0,
      sixes: 0,
      strikeRate: 0,
      isOut: false,
    };
    bat.runs += b.runs;
    if (b.extra_type !== "wd") bat.balls += 1;
    if (b.runs === 4) bat.fours += 1;
    if (b.runs === 6) bat.sixes += 1;
    if (b.is_wicket) bat.isOut = true;
    bat.strikeRate = bat.balls > 0 ? Number(((bat.runs / bat.balls) * 100).toFixed(1)) : 0;
    batterMap.set(b.batsman, bat);

    // Bowler stats
    const bowl = bowlerMap.get(b.bowler) || {
      name: b.bowler,
      legalBalls: 0,
      overs: "0.0",
      maidens: 0,
      runs: 0,
      wickets: 0,
      economy: 0,
    };
    bowl.runs += ballTotal;
    if (b.is_legal) bowl.legalBalls += 1;
    if (b.is_wicket) bowl.wickets += 1;
    bowl.overs = formatOvers(bowl.legalBalls);
    bowl.economy = calcRunRate(bowl.runs, bowl.legalBalls);
    bowlerMap.set(b.bowler, bowl);

    // Track maiden over eligibility (6 legal balls & 0 total runs conceded)
    const overKey = `${b.bowler}__${b.over_num}`;
    const overEntry = bowlerOverMap.get(overKey) || {
      bowler: b.bowler,
      legalCount: 0,
      runsConceded: 0,
    };
    if (b.is_legal) overEntry.legalCount += 1;
    overEntry.runsConceded += ballTotal;
    bowlerOverMap.set(overKey, overEntry);

    if (b.is_wicket) {
      wickets += 1;
      fallOfWickets.push({
        wicket: wickets,
        score: `${runs}/${wickets}`,
        over: formatOvers(legalBalls),
        batsman: b.batsman,
      });

      currentStand.isActive = false;
      partnerships.push(currentStand);
      currentStand = null;
    }
  }

  if (currentStand) {
    partnerships.push(currentStand);
  }

  // Finalize maidens per bowler
  for (const entry of bowlerOverMap.values()) {
    if (entry.legalCount === 6 && entry.runsConceded === 0) {
      const bowl = bowlerMap.get(entry.bowler);
      if (bowl) bowl.maidens += 1;
    }
  }

  const lastBall = innBalls.length > 0 ? innBalls[innBalls.length - 1] : null;

  return {
    innings,
    battingTeam,
    bowlingTeam,
    runs,
    wickets,
    legalBalls,
    overs: formatOvers(legalBalls),
    runRate: calcRunRate(runs, legalBalls),
    extras,
    activeBatter: lastBall ? (lastBall.is_wicket ? null : lastBall.batsman) : null,
    activeBowler: lastBall ? lastBall.bowler : null,
    overTotals,
    batters: Array.from(batterMap.values()),
    bowlers: Array.from(bowlerMap.values()),
    partnerships,
    fallOfWickets,
  };
}

export function generateDelivery(override?: BallOverride): {
  runs: number;
  extras: number;
  extraType: "wd" | "nb" | null;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
} {
  if (override && (override.runs !== undefined || override.isWicket !== undefined || override.extraType !== undefined)) {
    const extraType = override.extraType ?? null;
    const isLegal = extraType !== "wd" && extraType !== "nb";
    const extras = isLegal ? 0 : 1;
    const runs = override.runs ?? 0;
    const isWicket = Boolean(override.isWicket) && isLegal;
    return {
      runs,
      extras,
      extraType,
      isLegal,
      isWicket,
      wicketType: isWicket ? override.wicketType || "caught" : null,
    };
  }

  const r = Math.random();
  if (r < 0.05) {
    return { runs: 0, extras: 1, extraType: "wd", isLegal: false, isWicket: false, wicketType: null };
  }
  if (r < 0.08) {
    return { runs: 0, extras: 1, extraType: "nb", isLegal: false, isWicket: false, wicketType: null };
  }
  if (r < 0.14) {
    const types = ["bowled", "caught", "lbw"];
    const wicketType = types[Math.floor(Math.random() * types.length)];
    return { runs: 0, extras: 0, extraType: null, isLegal: true, isWicket: true, wicketType };
  }
  if (r < 0.38) return { runs: 0, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.68) return { runs: 1, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.80) return { runs: 2, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  if (r < 0.92) return { runs: 4, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
  return { runs: 6, extras: 0, extraType: null, isLegal: true, isWicket: false, wicketType: null };
}