const BASE_HTTP = process.env.BASE_HTTP || "http://localhost:4000";
const BASE_WS = process.env.BASE_WS || "ws://localhost:4000";
const CLIENT_COUNT = 50;

async function getCurrentLastSeq() {
  const res = await fetch(`${BASE_HTTP}/api/matches`);
  const data = await res.json();
  const demo = data.matches.find((m) => m.id === "demo");
  return demo ? demo.lastSeq : 0;
}

async function test50Clients() {
  console.log(`\n🧪 Test 1: Connecting ${CLIENT_COUNT} fans at once...`);
  const startSeq = await getCurrentLastSeq();
  const targetSeq = startSeq + 1;

  const arrivalTimes = [];
  const sockets = [];

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Timeout: only ${arrivalTimes.length}/${CLIENT_COUNT} got seq ${targetSeq}`));
    }, 10000);

    for (let i = 0; i < CLIENT_COUNT; i++) {
      const ws = new WebSocket(`${BASE_WS}/ws?matchId=demo`);
      sockets.push(ws);

      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(event.data);
        if (msg.type === "ball" && msg.seq === targetSeq) {
          arrivalTimes.push(Date.now());
          if (arrivalTimes.length === CLIENT_COUNT) {
            clearTimeout(timeout);
            resolve();
          }
        }
      });

      ws.addEventListener("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    }
  });

  sockets.forEach((ws) => ws.close());

  const spreadMs = Math.max(...arrivalTimes) - Math.min(...arrivalTimes);
  console.log(`✅ PASS Test 1: All ${CLIENT_COUNT} fans got ball #${targetSeq} within ${spreadMs} ms (< 1000ms)!`);
  if (spreadMs >= 1000) {
    throw new Error(`Too slow: ${spreadMs}ms >= 1000ms`);
  }
}

async function testReconnectReplay() {
  console.log(`\n🧪 Test 2: Reconnect replay (catching up missed balls)...`);
  const currentSeq = await getCurrentLastSeq();
  const sinceSeq = Math.max(0, currentSeq - 5);
  const expectedMissed = currentSeq - sinceSeq;

  const received = [];

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Reconnect test timeout")), 8000);
    const ws = new WebSocket(`${BASE_WS}/ws?matchId=demo&since=${sinceSeq}`);

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === "ball") {
        received.push(msg.seq);
        // Stop once we got all missed balls + 1 new live ball
        if (received.length >= expectedMissed + 1) {
          clearTimeout(timeout);
          ws.close();
          resolve();
        }
      }
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timeout);
      reject(err);
    });
  });

  // Check strictly increasing with NO gaps and NO duplicates
  for (let i = 0; i < received.length; i++) {
    const expected = sinceSeq + 1 + i;
    if (received[i] !== expected) {
      throw new Error(`Order mismatch! Expected seq ${expected}, got ${received[i]} in [${received.join(", ")}]`);
    }
  }

  console.log(`✅ PASS Test 2: Got exact sequence [${received.join(", ")}] after since=${sinceSeq} (0 missed, 0 duplicates)!`);
}

async function run() {
  await test50Clients();
  await testReconnectReplay();
  console.log("\n🎉 ALL WEBSOCKET TESTS PASSED!\n");
}

run().catch((err) => {
  console.error("\n❌ TEST FAILED:", err.message || err);
  process.exit(1);
});