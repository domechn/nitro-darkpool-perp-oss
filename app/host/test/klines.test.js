import assert from "node:assert/strict";
import { createKlines } from "../klines.js";

const k = createKlines();
// ticks inside one 1m bar, then next bar
k.tick(100, 60); k.tick(110, 70); k.tick(95, 80); k.tick(105, 119); k.tick(106, 120);
let m = k.get("1m", 10);
assert.deepEqual(m, [{ t: 60, o: 100, h: 110, l: 95, c: 105 }, { t: 120, o: 106, h: 106, l: 106, c: 106 }]);
// the same ticks land in a single 5m and 1h bar
assert.deepEqual(k.get("5m", 10), [{ t: 0, o: 100, h: 110, l: 95, c: 106 }]);
assert.equal(k.get("1h", 10).length, 1);
// bad price and backwards clock are ignored
k.tick(0, 200); k.tick(NaN, 200); k.tick(1, 10);
assert.equal(k.get("1m", 10).length, 2);
// limit
assert.equal(k.get("1m", 1).length, 1);
// backfill: REST bar merges with the live bar for the same open time, history is sorted
k.backfill("1m", [[0, "90", "91", "89", "90.5"], [60000, "99", "112", "94", "104"], [120000, "106", "106", "106", "106"]]);
m = k.get("1m", 10);
assert.deepEqual(m.map((b) => b.t), [0, 60, 120]);
assert.deepEqual(m[1], { t: 60, o: 99, h: 112, l: 94, c: 105 });
console.log("klines tests passed");
