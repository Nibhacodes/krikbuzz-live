import type http from "http";
import type { IncomingMessage } from "http";
import { WebSocketServer, WebSocket } from "ws";
import { pool } from "../db.js";
import type { BallRow } from "../cricket/engine.js";
import type { MatchSnapshot } from "../cricket/simulator.js";
import { getMatchSnapshot } from "../cricket/simulator.js";

export interface BallWsMessage {
  type: "ball";
  matchId: string;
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
  ball: BallRow;
  scoreboard?: MatchSnapshot["scoreboard"];
}

interface ClientState {
  ws: WebSocket;
  matchId: string;
  isReady: boolean;
  buffer: Array<{ payload: Record<string, unknown>; raw: string }>;
  lastSentSeq: number;
}

const rooms = new Map<string, Set<ClientState>>();
const aliveMap = new WeakMap<WebSocket, boolean>();

// In-memory hot caches prevent a DB "thundering herd" when 50+ fans connect at once!
const snapshotCache = new Map<string, MatchSnapshot>();
const recentBallsCache = new Map<string, BallRow[]>();
const MAX_CACHED_BALLS = 100;

let wss: WebSocketServer | null = null;

function formatBallMessage(
  ball: BallRow,
  scoreboard?: MatchSnapshot["scoreboard"]
): BallWsMessage {
  return {
    type: "ball",
    matchId: ball.match_id,
    seq: ball.seq,
    cycle: ball.cycle,
    innings: ball.innings,
    over: ball.over_num,
    ballInOver: ball.ball_in_over,
    batsman: ball.batsman,
    bowler: ball.bowler,
    runs: ball.runs,
    extras: ball.extras,
    extraType: ball.extra_type,
    isLegal: ball.is_legal,
    isWicket: ball.is_wicket,
    wicketType: ball.wicket_type,
    commentary: ball.commentary,
    ball,
    ...(scoreboard ? { scoreboard } : {}),
  };
}

function safeSendRaw(ws: WebSocket, raw: string) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(raw);
  }
}

function removeClient(client: ClientState) {
  const room = rooms.get(client.matchId);
  if (!room) return;
  room.delete(client);
  if (room.size === 0) {
    rooms.delete(client.matchId);
  }
}

function updateRecentBallCache(ball: BallRow) {
  const list = recentBallsCache.get(ball.match_id) || [];
  if (list.length > 0 && list[list.length - 1].seq >= ball.seq) return;
  list.push(ball);
  if (list.length > MAX_CACHED_BALLS) {
    list.splice(0, list.length - MAX_CACHED_BALLS);
  }
  recentBallsCache.set(ball.match_id, list);
}

export function broadcastToMatch(matchId: string, payload: Record<string, unknown>) {
  // Update cached commentary text in RAM so fresh viewers see latest commentary too
  if (payload.type === "commentary" && typeof payload.seq === "number") {
    const list = recentBallsCache.get(matchId);
    const hit = list?.find((b) => b.seq === payload.seq);
    if (hit) hit.commentary = String(payload.commentary || "");
  }

  const room = rooms.get(matchId);
  if (!room || room.size === 0) return;

  // Serialize JSON ONCE for all connected fans (saves CPU during spikes!)
  const raw = JSON.stringify(payload);

  for (const client of room) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;

    if (!client.isReady) {
      client.buffer.push({ payload, raw });
      continue;
    }

    if (payload.type === "ball" && typeof payload.seq === "number") {
      if (payload.seq <= client.lastSentSeq) continue;
      client.lastSentSeq = payload.seq;
    }

    safeSendRaw(client.ws, raw);
  }
}

export function broadcastBall(ball: BallRow, snapshot: MatchSnapshot) {
  snapshotCache.set(ball.match_id, snapshot);
  updateRecentBallCache(ball);

  const message = formatBallMessage(ball, snapshot.scoreboard);
  broadcastToMatch(ball.match_id, message as unknown as Record<string, unknown>);
}

export function getConnectedClientCount(): number {
  let total = 0;
  for (const room of rooms.values()) total += room.size;
  return total;
}

export function setupWebSocketHub(server: http.Server) {
  if (wss) return wss;

  wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", async (ws: WebSocket, req: IncomingMessage) => {
    aliveMap.set(ws, true);
    ws.on("pong", () => aliveMap.set(ws, true));

    const host = req.headers.host || "localhost";
    const url = new URL(req.url || "/ws", `http://${host}`);
    const matchId = (url.searchParams.get("matchId") || "demo").trim();
    const sinceParam = url.searchParams.get("since");

    const hasSince = sinceParam !== null && sinceParam.trim() !== "";
    const parsedSince = hasSince ? Number(sinceParam) : 0;
    const since = Number.isFinite(parsedSince) && parsedSince >= 0 ? Math.floor(parsedSince) : 0;

    const client: ClientState = {
      ws,
      matchId,
      isReady: false,
      buffer: [],
      lastSentSeq: since,
    };

    if (!rooms.has(matchId)) {
      rooms.set(matchId, new Set());
    }
    rooms.get(matchId)!.add(client);

    ws.on("close", () => removeClient(client));
    ws.on("error", () => removeClient(client));

    try {
      // 1. Hot snapshot from RAM (0 DB queries during 50-client bursts!)
      let snapshot = snapshotCache.get(matchId) || null;
      if (!snapshot) {
        snapshot = await getMatchSnapshot(matchId);
        if (snapshot) snapshotCache.set(matchId, snapshot);
      }

      if (!snapshot) {
        safeSendRaw(ws, JSON.stringify({ type: "error", message: `Match '${matchId}' not found` }));
        ws.close(1008, "Match not found");
        return;
      }

      if (ws.readyState !== WebSocket.OPEN) return;

      safeSendRaw(
        ws,
        JSON.stringify({
          type: "snapshot",
          matchId,
          lastSeq: snapshot.lastSeq,
          scoreboard: snapshot.scoreboard,
        })
      );

      // 2. Replay missed balls from RAM ring buffer when possible, else Postgres
      let replayBalls: BallRow[] = [];
      const cached = recentBallsCache.get(matchId) || [];

      if (hasSince) {
        if (cached.length > 0 && since >= cached[0].seq - 1) {
          replayBalls = cached.filter((b) => b.seq > since);
        } else {
          const res = await pool.query(
            `SELECT * FROM balls
             WHERE match_id = $1 AND seq > $2
             ORDER BY seq ASC`,
            [matchId, since]
          );
          replayBalls = res.rows as BallRow[];
        }
      } else if (cached.length > 0) {
        replayBalls = cached
          .filter((b) => b.cycle === snapshot!.match.cycle)
          .slice(-20);
      } else {
        const res = await pool.query(
          `SELECT * FROM (
             SELECT * FROM balls
             WHERE match_id = $1 AND cycle = $2
             ORDER BY seq DESC
             LIMIT 20
           ) recent
           ORDER BY seq ASC`,
          [matchId, snapshot.match.cycle]
        );
        replayBalls = res.rows as BallRow[];
      }

      for (const ball of replayBalls) {
        if (hasSince && ball.seq <= client.lastSentSeq) continue;
        client.lastSentSeq = Math.max(client.lastSentSeq, ball.seq);
        safeSendRaw(ws, JSON.stringify(formatBallMessage(ball)));
      }

      // 3. Flush buffered live messages in order (deduplicated!)
      const queued = client.buffer;
      client.buffer = [];
      for (const item of queued) {
        if (item.payload.type === "ball" && typeof item.payload.seq === "number") {
          if (item.payload.seq <= client.lastSentSeq) continue;
          client.lastSentSeq = item.payload.seq;
        }
        safeSendRaw(ws, item.raw);
      }

      client.isReady = true;
    } catch (err) {
      console.error("WS connection setup error:", err);
      safeSendRaw(ws, JSON.stringify({ type: "error", message: "Failed to initialize match stream" }));
      removeClient(client);
      ws.close(1011, "Internal error");
    }
  });

  const heartbeat = setInterval(() => {
    if (!wss) return;
    for (const ws of wss.clients) {
      if (aliveMap.get(ws) === false) {
        ws.terminate();
        continue;
      }
      aliveMap.set(ws, false);
      ws.ping();
    }
  }, 30_000);

  wss.on("close", () => clearInterval(heartbeat));
  console.log("🔌 Native WebSocket hub ready at /ws?matchId=<id>&since=<seq>");
  return wss;
}