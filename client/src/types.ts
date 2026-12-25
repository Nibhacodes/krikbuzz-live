export type Bucket = "0-5" | "6-10" | "11+";

export interface AuthUser {
  id: number;
  name: string;
  email: string;
  role: "fan" | "admin";
}

export interface Scoreboard {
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
  maidens?: number;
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
  activeBatter?: string | null;
  activeBowler?: string | null;
  overTotals: Record<number, number>;
  batters: BatterStats[];
  bowlers: BowlerStats[];
  partnerships?: PartnershipStats[];
  fallOfWickets: { wicket: number; score: string; over: string; batsman: string }[];
}

export interface MatchSnapshot {
  match: {
    id: string;
    title: string;
    team_a: string;
    team_b: string;
    overs_limit: number;
    status: string;
    current_innings: number;
    cycle: number;
  };
  lastSeq: number;
  scoreboard: Scoreboard;
  innings1: InningsSummary;
  innings2: InningsSummary;
}

export interface BallItem {
  seq: number;
  cycle: number;
  innings: number;
  over: number;
  ballInOver: number;
  batsman: string;
  bowler: string;
  runs: number;
  extras: number;
  extraType: string | null;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
  commentary: string | null;
}

export interface LeaderboardEntry {
  rank: number;
  userId: number;
  name: string;
  points: number;
  predictionsCount: number;
  scoredCount?: number;
  correctCount?: number;
  accuracy?: number;
}

export interface PredictionItem {
  id: number;
  innings: number;
  over: number;
  bucket: Bucket;
  points: number;
  scored: boolean;
  actualRuns?: number | null;
  actualBucket?: Bucket | null;
}

export interface ChatMessage {
  id: number;
  match_id: string;
  user_id: number;
  user_name: string;
  text: string;
  created_at: string;
}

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