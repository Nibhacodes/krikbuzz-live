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
  console.log(`\n🧪 Test 1: Connecting ${CLIENT_COUNT} fans and waiting for all open...`);
  const sockets = [];
  const arrivalMap = new Map(); // socketIndex -> timestamp
  let targetSeq = null;
  let allOpen = false;
  let baselineSeq = 0;

  await new Promise((resolve, reject) => {
    let openCount = 0;
    const timeout = setTimeout(() => {
      reject(
        new Error(
          `Timeout: open=${openCount}/${CLIENT_COUNT}, gotBall=${arrivalMap.size}/${CLIENT_COUNT} (targetSeq=${targetSeq})`
        )
      );
    }, 20000);

    for (let i = 0; i < CLIENT_COUNT; i++) {
      const ws = new WebSocket(`${BASE_WS}/ws?matchId=demo`);
      sockets.push(ws);

      ws.addEventListener("open", () => {
        openCount += 1;
        if (openCount === CLIENT_COUNT) {
          allOpen = true;
          console.log(`   ↳ ${CLIENT_COUNT}/${CLIENT_COUNT} connected! Waiting for next live ball...`);
        }
      });

      ws.addEventListener("message", (event) => {
        const msg = JSON.parse(event.data);
        if (msg.type === "snapshot" && typeof msg.lastSeq === "number") {
          baselineSeq = Math.max(baselineSeq, msg.lastSeq);
          return;
        }
        if (msg.type !== "ball") return;

        if (!allOpen) {
          baselineSeq = Math.max(baselineSeq, msg.seq);
          return;
        }

        if (targetSeq === null && msg.seq > baselineSeq) {
          targetSeq = msg.seq;
        }

        if (targetSeq !== null && msg.seq === targetSeq && !arrivalMap.has(i)) {
          arrivalMap.set(i, Date.now());
          if (arrivalMap.size === CLIENT_COUNT) {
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

  const times = Array.from(arrivalMap.values());
  const spreadMs = Math.max(...times) - Math.min(...times);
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
    const timeout = setTimeout(() => reject(new Error("Reconnect test timeout")), 10000);
    const ws = new WebSocket(`${BASE_WS}/ws?matchId=demo&since=${sinceSeq}`);

    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.type === "ball") {
        received.push(msg.seq);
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
  console.log("\n🎉 ALL LIVE WEBSOCKET TESTS PASSED!\n");
}

run().catch((err) => {
  console.error("\n❌ TEST FAILED:", err.message || err);
  process.exit(1);
});