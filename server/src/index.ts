import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import path from "path";
import fs from "fs";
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

// API Routes
app.use("/api/auth", authRoutes);
app.use("/api/matches", matchesRoutes);
app.use("/api/matches", predictionsRoutes);
app.use("/api/matches", chatRoutes);
app.use("/api/matches", askRoutes);

// Proper JSON 404 for unknown /api routes
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "API route not found" });
});

// Serve built React frontend (client/dist) from the SAME single origin!
const clientDistPath = path.resolve(__dirname, "../../client/dist");
if (fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/ws")) return next();
    res.sendFile(path.join(clientDistPath, "index.html"));
  });
  console.log(`📦 Serving frontend from ${clientDistPath}`);
}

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