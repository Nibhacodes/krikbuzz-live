import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import { initDb } from "./db.js";
import authRoutes from "./routes/auth.js";
import matchesRoutes from "./routes/matches.js";
import predictionsRoutes, { scoreOverPredictions } from "./routes/predictions.js";
import chatRoutes from "./routes/chat.js";
import askRoutes from "./routes/ask.js";
import { generateBallCommentaryAsync, generateInningsSummary } from "./ai/matchAi.js";
import { registerSimulatorHooks, startDemoSimulator } from "./cricket/simulator.js";
import { setupWebSocketHub, broadcastBall } from "./ws/hub.js";

const app = express();
app.use(cors());
app.use(express.json());

// Required Contract: GET /api/health -> { "status": "ok" }
app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

// Routes
app.use("/api/auth", authRoutes);
app.use("/api/matches", matchesRoutes);
app.use("/api/matches", predictionsRoutes);
app.use("/api/matches", chatRoutes);
app.use("/api/matches", askRoutes);

const PORT = Number(process.env.PORT || 4000);
const server = http.createServer(app);

async function start() {
  await initDb();

  setupWebSocketHub(server);

  registerSimulatorHooks({
    onBall: (ball, snapshot) => {
      // 1. Send ball IMMEDIATELY (never wait for AI!)
      broadcastBall(ball, snapshot);
      // 2. Generate 1-line commentary in the background
      generateBallCommentaryAsync(ball, snapshot);
    },
    onOverComplete: async (matchId, cycle, innings, overNum, overRuns) => {
      await scoreOverPredictions(matchId, cycle, innings, overNum, overRuns);
    },
    onInningsComplete: async (matchId, cycle, innings, snapshot) => {
      await generateInningsSummary(matchId, cycle, innings, snapshot);
    },
  });

  server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    startDemoSimulator(2500);
  });
}

start().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
