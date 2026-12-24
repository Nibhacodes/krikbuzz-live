import assert from "node:assert/strict";
import enginePkg from "./dist/cricket/engine.js";

const { formatOvers, calcRunRate, getBucketForRuns, computeInningsSummary } = enginePkg;

// Same scoring matrix as routes/predictions.ts
const BUCKETS = ["0-5", "6-10", "11+"];
function calcPredictionPoints(predicted, actual) {
  if (predicted === actual) return 10;
  return Math.abs(BUCKETS.indexOf(predicted) - BUCKETS.indexOf(actual)) === 1 ? 3 : 0;
}

console.log("\n🧪 Running pure unit tests (cricket math & scoring)...\n");

// 1. Legal overs formatting (never displays .6)
assert.equal(formatOvers(0), "0.0");
assert.equal(formatOvers(5), "0.5");
assert.equal(formatOvers(6), "1.0");
assert.equal(formatOvers(11), "1.5");
assert.equal(formatOvers(12), "2.0");
console.log("✅ 1. formatOvers -> exact legal-ball notation (never .6)");

// 2. Run rate (division-by-zero safe + decimal accuracy)
assert.equal(calcRunRate(0, 0), 0);
assert.equal(calcRunRate(11, 10), 6.6);
assert.equal(calcRunRate(30, 16), 11.25);
console.log("✅ 2. calcRunRate -> safe at 0 balls & exact decimals");

// 3. Bucket boundaries
assert.equal(getBucketForRuns(0), "0-5");
assert.equal(getBucketForRuns(5), "0-5");
assert.equal(getBucketForRuns(6), "6-10");
assert.equal(getBucketForRuns(10), "6-10");
assert.equal(getBucketForRuns(11), "11+");
assert.equal(getBucketForRuns(24), "11+");
console.log("✅ 3. getBucketForRuns -> exact boundaries (0-5, 6-10, 11+)");

// 4. Scorecard aggregation with wide, no-ball, 4, 6, and wicket
const sampleBalls = [
  { match_id: "t", seq: 1, cycle: 1, innings: 1, over_num: 1, ball_in_over: 1, batsman: "R. Sharma", bowler: "J. Hazlewood", runs: 0, extras: 1, extra_type: "wd", is_legal: false, is_wicket: false, wicket_type: null, commentary: null },
  { match_id: "t", seq: 2, cycle: 1, innings: 1, over_num: 1, ball_in_over: 1, batsman: "R. Sharma", bowler: "J. Hazlewood", runs: 0, extras: 1, extra_type: "nb", is_legal: false, is_wicket: false, wicket_type: null, commentary: null },
  { match_id: "t", seq: 3, cycle: 1, innings: 1, over_num: 1, ball_in_over: 1, batsman: "R. Sharma", bowler: "J. Hazlewood", runs: 4, extras: 0, extra_type: null, is_legal: true, is_wicket: false, wicket_type: null, commentary: null },
  { match_id: "t", seq: 4, cycle: 1, innings: 1, over_num: 1, ball_in_over: 2, batsman: "R. Sharma", bowler: "J. Hazlewood", runs: 6, extras: 0, extra_type: null, is_legal: true, is_wicket: false, wicket_type: null, commentary: null },
  { match_id: "t", seq: 5, cycle: 1, innings: 1, over_num: 1, ball_in_over: 3, batsman: "R. Sharma", bowler: "J. Hazlewood", runs: 0, extras: 0, extra_type: null, is_legal: true, is_wicket: true, wicket_type: "bowled", commentary: null },
];

const summary = computeInningsSummary(sampleBalls, 1, "Team A", "Team B");
assert.equal(summary.runs, 12);
assert.equal(summary.extras, 2);
assert.equal(summary.legalBalls, 3);
assert.equal(summary.overs, "0.3");
assert.equal(summary.wickets, 1);
assert.equal(summary.batters[0].runs, 10);
assert.equal(summary.batters[0].balls, 4); // wide excluded from balls faced!
assert.equal(summary.batters[0].fours, 1);
assert.equal(summary.batters[0].sixes, 1);
assert.equal(summary.batters[0].isOut, true);
assert.equal(summary.bowlers[0].overs, "0.3");
assert.equal(summary.bowlers[0].wickets, 1);
assert.equal(summary.fallOfWickets.length, 1);
console.log("✅ 4. computeInningsSummary -> wide, no-ball, 4, 6 & wicket exact");

// 5. Prediction scoring matrix (+10 exact, +3 adjacent, 0 opposite)
assert.equal(calcPredictionPoints("0-5", "0-5"), 10);
assert.equal(calcPredictionPoints("6-10", "6-10"), 10);
assert.equal(calcPredictionPoints("11+", "11+"), 10);
assert.equal(calcPredictionPoints("0-5", "6-10"), 3);
assert.equal(calcPredictionPoints("6-10", "0-5"), 3);
assert.equal(calcPredictionPoints("6-10", "11+"), 3);
assert.equal(calcPredictionPoints("11+", "6-10"), 3);
assert.equal(calcPredictionPoints("0-5", "11+"), 0);
assert.equal(calcPredictionPoints("11+", "0-5"), 0);
console.log("✅ 5. Prediction scoring -> +10 exact, +3 adjacent, 0 opposite");

console.log("\n🎉 ALL 5 UNIT TEST SUITES PASSED!\n");