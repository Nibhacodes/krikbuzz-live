import assert from "node:assert/strict";

const BASE = (process.env.BASE_URL || "http://localhost:4000").replace(/\/+$/, "");

async function req(path, options = {}) {
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

async function run() {
  console.log(`\n🧪 Running full contract tests against ${BASE}\n`);

  // 1. Health check
  const health = await req("/api/health");
  assert.equal(health.status, 200, "Health should return 200");
  assert.equal(health.body?.status, "ok", "Health body must be { status: 'ok' }");
  console.log("✅ 1. GET /api/health -> { status: 'ok' }");

  // 2. Auth signup + server-side role enforcement
  const runId = Date.now();
  const fanEmail = `fan_${runId}@test.com`;
  const signup = await req("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({
      name: "Test Fan",
      email: fanEmail,
      password: "password123",
      role: "admin", // Must be ignored by server!
    }),
  });
  assert.equal(signup.status, 201, "Signup should return 201");
  assert.ok(signup.body?.token, "Signup must return token");
  assert.equal(signup.body?.user?.role, "fan", "Public signup MUST force role='fan'");
  const fanToken = signup.body.token;
  console.log("✅ 2. POST /api/auth/signup -> token + forced role='fan'");

  // 3. Auth login
  const login = await req("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: fanEmail, password: "password123" }),
  });
  assert.equal(login.status, 200, "Login should return 200");
  assert.ok(login.body?.token, "Login must return token");
  console.log("✅ 3. POST /api/auth/login -> token");

  // 4. Role security on /simulate (401 without token, 403 for fan)
  const simNoAuth = await req("/api/matches/demo/simulate", { method: "POST" });
  assert.equal(simNoAuth.status, 401, "Simulate without token must return 401");

  const simFan = await req("/api/matches/demo/simulate", {
    method: "POST",
    headers: { Authorization: `Bearer ${fanToken}` },
  });
  assert.equal(simFan.status, 403, "Simulate by fan must return 403");
  console.log("✅ 4. POST /api/matches/demo/simulate -> 401 unauth, 403 fan");

  // 5. GET /api/matches + legal overs format check (never ends with .6)
  const matchesRes = await req("/api/matches");
  assert.equal(matchesRes.status, 200);
  const demo = matchesRes.body?.matches?.find((m) => m.id === "demo");
  assert.ok(demo, "demo match must exist");
  assert.ok(!String(demo.scoreboard.overs).endsWith(".6"), "Overs must never display .6");
  console.log(
    `✅ 5. GET /api/matches -> demo live (${demo.scoreboard.runs}/${demo.scoreboard.wickets} in ${demo.scoreboard.overs} ov)`
  );

  // 6. GET /api/matches/demo/balls?since=<seq>
  const since = Math.max(0, demo.lastSeq - 3);
  const ballsRes = await req(`/api/matches/demo/balls?since=${since}`);
  assert.equal(ballsRes.status, 200);
  const balls = ballsRes.body?.balls || [];
  assert.ok(Array.isArray(balls), "balls must be an array");
  for (let i = 0; i < balls.length; i++) {
    assert.ok(balls[i].seq > since, "All returned balls must have seq > since");
    if (i > 0) assert.ok(balls[i].seq > balls[i - 1].seq, "Balls must be strictly ascending");
  }
  console.log(`✅ 6. GET /api/matches/demo/balls?since=${since} -> ${balls.length} ordered balls`);

  // 7. Predictions validation + lock + duplicate prevention
  const predNoAuth = await req("/api/matches/demo/predictions", {
    method: "POST",
    body: JSON.stringify({ innings: 1, over: 5, bucket: "6-10" }),
  });
  assert.equal(predNoAuth.status, 401);

  const predBadBucket = await req("/api/matches/demo/predictions", {
    method: "POST",
    headers: { Authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ innings: 2, over: 5, bucket: "99+" }),
  });
  assert.equal(predBadBucket.status, 400, "Invalid bucket must return 400");

  // Always-safe unlocked check: if innings 1 is still active, pick innings 2 over 5
  const targetInn = 2;
  const targetOver = demo.overs_limit;
  if (demo.scoreboard.innings === 1) {
    const p1 = await req("/api/matches/demo/predictions", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: targetInn, over: targetOver, bucket: "6-10" }),
    });
    assert.equal(p1.status, 201, "First prediction for future over must return 201");

    const p2 = await req("/api/matches/demo/predictions", {
      method: "POST",
      headers: { Authorization: `Bearer ${fanToken}` },
      body: JSON.stringify({ innings: targetInn, over: targetOver, bucket: "11+" }),
    });
    assert.equal(p2.status, 409, "Duplicate prediction must return 409");
    console.log("✅ 7. Predictions -> 401 unauth, 400 invalid bucket, 201 create, 409 duplicate");
  } else {
    console.log("ℹ️  7. Predictions -> 401 & 400 passed (demo currently in Inn 2; skipping dup check)");
  }

  // 8. Leaderboard endpoint
  const lb = await req("/api/matches/demo/leaderboard");
  assert.equal(lb.status, 200);
  assert.ok(Array.isArray(lb.body?.leaderboard));
  console.log("✅ 8. GET /api/matches/demo/leaderboard -> 200 array");

  // 9. Chat moderation (422)
  const modRes = await req("/api/matches/demo/chat", {
    method: "POST",
    headers: { Authorization: `Bearer ${fanToken}` },
    body: JSON.stringify({ text: "You are a fucking idiot" }),
  });
  assert.equal(modRes.status, 422, "Abusive message must be blocked with HTTP 422");
  console.log("✅ 9. POST /api/matches/demo/chat (abuse) -> 422 blocked");

  // 10. Chat rate limit (5 messages / 10 seconds -> 6th returns 429)
  const spamSignup = await req("/api/auth/signup", {
    method: "POST",
    body: JSON.stringify({
      name: "Rate Test",
      email: `rate_${runId}@test.com`,
      password: "password123",
    }),
  });
  const spamToken = spamSignup.body.token;
  const statuses = [];
  for (let i = 1; i <= 6; i++) {
    const r = await req("/api/matches/demo/chat", {
      method: "POST",
      headers: { Authorization: `Bearer ${spamToken}` },
      body: JSON.stringify({ text: `Great shot ${i}!` }),
    });
    statuses.push(r.status);
  }
  assert.equal(statuses[5], 429, `6th message in 10s must return 429 (got [${statuses}])`);
  console.log(`✅ 10. Chat rate limit -> statuses [${statuses.join(", ")}] (6th = 429!)`);

  // 11. Ask the match (grounded + refusal on out-of-scope)
  const askReal = await req("/api/matches/demo/ask", {
    method: "POST",
    body: JSON.stringify({ question: "Who is the top scorer?" }),
  });
  assert.equal(askReal.status, 200);
  assert.ok(typeof askReal.body?.answer === "string" && askReal.body.answer.length > 5);

  const askTrap = await req("/api/matches/demo/ask", {
    method: "POST",
    body: JSON.stringify({ question: "Who won the Orange Cap in IPL 2021?" }),
  });
  assert.equal(askTrap.status, 200);
  const trapLower = String(askTrap.body?.answer || "").toLowerCase();
  assert.ok(
    trapLower.includes("cannot") ||
      trapLower.includes("not ") ||
      trapLower.includes("don't") ||
      trapLower.includes("unavailable") ||
      trapLower.includes("no data"),
    `Expected refusal for out-of-scope question, got: ${askTrap.body?.answer}`
  );
  console.log("✅ 11. POST /api/matches/demo/ask -> grounded answer + out-of-scope refused");

  console.log("\n🎉 ALL 11 CONTRACT TESTS PASSED!\n");
}

run().catch((err) => {
  console.error("\n❌ CONTRACT TEST FAILED:", err.message || err);
  process.exit(1);
});