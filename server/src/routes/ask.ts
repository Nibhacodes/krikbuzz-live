import { Router, Request, Response } from "express";
import { z } from "zod";
import { answerMatchQuestion, getMatchSummaries } from "../ai/matchAi.js";

const router = Router();

const askSchema = z.object({
  question: z
    .string()
    .trim()
    .min(2, "Please ask a valid question")
    .max(300, "Question too long (max 300 chars)"),
});

// Required Contract: POST /api/matches/:id/ask { question } -> { "answer": "..." }
router.post("/:id/ask", async (req: Request, res: Response) => {
  const parsed = askSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid question" });
    return;
  }

  try {
    const answer = await answerMatchQuestion(req.params.id, parsed.data.question);
    res.json({ answer });
  } catch (err: any) {
    if (err.message === "MATCH_NOT_FOUND") {
      res.status(404).json({ error: "Match not found" });
      return;
    }
    console.error("POST /ask error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// G2 helper for UI: GET /api/matches/:id/summaries
router.get("/:id/summaries", (req: Request, res: Response) => {
  res.json({ summaries: getMatchSummaries(req.params.id) });
});

export default router;