export interface ModerationResult {
  abusive: boolean;
  reason: string;
  source: "local-filter" | "llm" | "fallback";
}

// Track brief cooldown if free-tier API hits 429 rate limit
let cooldownUntil = 0;

function getLlmConfig() {
  const apiKey =
    process.env.LLM_API_KEY || process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY || "";
  const baseUrl = (
    process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1"
  ).replace(/\/+$/, "");
  const model = process.env.LLM_MODEL || "openai/gpt-oss-20b";
  return { apiKey, baseUrl, model };
}

export async function callLLM(
  systemPrompt: string,
  userPrompt: string,
  options?: { maxTokens?: number; temperature?: number; timeoutMs?: number }
): Promise<string | null> {
  const { apiKey, baseUrl, model } = getLlmConfig();
  if (!apiKey) return null;
  if (Date.now() < cooldownUntil) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs ?? 4500);

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        max_tokens: options?.maxTokens ?? 180,
        temperature: options?.temperature ?? 0.3,
      }),
      signal: controller.signal,
    });

    if (res.status === 429) {
      // Free-tier quota hit -> pause LLM calls for 20s instead of spamming errors
      cooldownUntil = Date.now() + 20_000;
      console.warn("LLM rate-limited (429) — using fallback for 20s");
      return null;
    }

    if (!res.ok) {
      console.warn(`LLM HTTP ${res.status}`);
      return null;
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = data.choices?.[0]?.message?.content?.trim();
    return content || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

// Fast deterministic filter (English + Hinglish abuse) with word boundaries
// so normal cricket words like "shot", "pass", "class" are NEVER blocked!
const LOCAL_ABUSE_PATTERNS: RegExp[] = [
  /\b(fuck|fucking|fucker|shit|bullshit|bitch|bastard|asshole|dick|cunt|slut|whore|moron|idiot|stupid|loser|retard|scumbag|trash)\b/i,
  /\b(kill yourself|kys|go die|i will kill you|threat|terrorist|rape|nazi)\b/i,
  /\b(madarchod|bhenchod|chutiya|harami|kamina|kutta|kutti|gandu|randi|bsdk|mc|bc|bhosdike)\b/i,
];

export async function moderateChatMessage(text: string): Promise<ModerationResult> {
  // Layer 1: Instant local blocklist (< 1ms, saves API quota)
  for (const pattern of LOCAL_ABUSE_PATTERNS) {
    if (pattern.test(text)) {
      return {
        abusive: true,
        reason: "Message contains abusive or disrespectful language",
        source: "local-filter",
      };
    }
  }

  // Layer 2: AI moderation for subtle harassment, threats, hate speech
  const reply = await callLLM(
    `You are a strict live-sports chat moderator.
Decide if the fan message contains abuse, insults, harassment, hate speech, sexual content, slurs, threats, or toxic bullying (in English or Hinglish/Hindi).
Normal cricket banter like "What a shot!", "Bad bowling", "RCB will lose today!" is SAFE.
Respond with ONLY raw JSON, no markdown:
{"abusive": true, "reason": "short reason"} OR {"abusive": false, "reason": "safe"}`,
    `Message: ${text}`,
    { maxTokens: 60, temperature: 0.1, timeoutMs: 3500 }
  );

  if (reply) {
    try {
      const cleaned = reply.replace(/```json|```/g, "").trim();
      const parsed = JSON.parse(cleaned) as { abusive?: boolean; reason?: string };
      if (typeof parsed.abusive === "boolean") {
        return {
          abusive: parsed.abusive,
          reason: parsed.reason || (parsed.abusive ? "Flagged by AI moderator" : "safe"),
          source: "llm",
        };
      }
    } catch {
      // Fall through safely if LLM returned non-JSON
    }
  }

  return { abusive: false, reason: "safe", source: "fallback" };
}