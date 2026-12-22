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
  buffer: Array<Record<string, unknown>>;
  lastSentSeq: number;
}

const rooms = new Map<string, Set<ClientState>>();
const aliveMap = new WeakMap<WebSocket, boolean>();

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

function safeSend(ws: WebSocket, payload: Record<string, unknown>) {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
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

export function broadcastToMatch(matchId: string, payload: Record<string, unknown>) {
  const room = rooms.get(matchId);
  if (!room || room.size === 0) return;

  for (const client of room) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;

    if (!client.isReady) {
      client.buffer.push(payload);
      continue;
    }

    if (payload.type === "ball" && typeof payload.seq === "number") {
      if (payload.seq <= client.lastSentSeq) continue;
      client.lastSentSeq = payload.seq;
    }

    safeSend(client.ws, payload);
  }
}

export function broadcastBall(ball: BallRow, snapshot: MatchSnapshot) {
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
      const snapshot = await getMatchSnapshot(matchId);
      if (!snapshot) {
        safeSend(ws, { type: "error", message: `Match '${matchId}' not found` });
        ws.close(1008, "Match not found");
        return;
      }

      if (ws.readyState !== WebSocket.OPEN) return;

      safeSend(ws, {
        type: "snapshot",
        matchId,
        lastSeq: snapshot.lastSeq,
        scoreboard: snapshot.scoreboard,
      });

      let replayBalls: BallRow[] = [];
      if (hasSince) {
        const res = await pool.query(
          `SELECT * FROM balls
           WHERE match_id = $1 AND seq > $2
           ORDER BY seq ASC`,
          [matchId, since]
        );
        replayBalls = res.rows as BallRow[];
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
        if (ball.seq <= client.lastSentSeq && hasSince) continue;
        client.lastSentSeq = Math.max(client.lastSentSeq, ball.seq);
        safeSend(ws, formatBallMessage(ball) as unknown as Record<string, unknown>);
      }

      const queued = client.buffer;
      client.buffer = [];
      for (const payload of queued) {
        if (payload.type === "ball" && typeof payload.seq === "number") {
          if (payload.seq <= client.lastSentSeq) continue;
          client.lastSentSeq = payload.seq;
        }
        safeSend(ws, payload);
      }

      client.isReady = true;
    } catch (err) {
      console.error("WS connection setup error:", err);
      safeSend(ws, { type: "error", message: "Failed to initialize match stream" });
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