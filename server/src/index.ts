import "dotenv/config";
import express from "express";
import cors from "cors";
import http from "http";
import { initDb } from "./db.js";
import authRoutes from "./routes/auth.js";
import matchesRoutes from "./routes/matches.js";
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

const PORT = Number(process.env.PORT || 4000);
const server = http.createServer(app);

async function start() {
  await initDb();

  // Attach native WebSocket server on the SAME port (/ws?matchId=<id>&since=<seq>)
  setupWebSocketHub(server);

  // Whenever simulator creates a ball -> push immediately to all WebSocket clients!
  registerSimulatorHooks({
    onBall: (ball, snapshot) => {
      broadcastBall(ball, snapshot);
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