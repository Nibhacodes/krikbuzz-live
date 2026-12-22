import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import { initDb } from "./db.js";
import authRoutes from "./routes/auth.js";
import matchesRoutes from "./routes/matches.js";
import predictionsRoutes, { scoreOverPredictions } from "./routes/predictions.js";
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

const PORT = Number(process.env.PORT || 4000);
const server = http.createServer(app);

async function start() {
  await initDb();

  // Attach native WebSocket server on the SAME port
  setupWebSocketHub(server);

  // Hooks: ball -> WS fan-out, over complete -> auto-score predictions & push leaderboard
  registerSimulatorHooks({
    onBall: (ball, snapshot) => {
      broadcastBall(ball, snapshot);
    },
    onOverComplete: async (matchId, cycle, innings, overNum, overRuns) => {
      await scoreOverPredictions(matchId, cycle, innings, overNum, overRuns);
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