import assert from "node:assert/strict";
import test from "node:test";
import { refreshDueScore, refreshIntervalMs } from "../../src/lib/refreshSchedule.mjs";

const minute = 60_000;
const now = Date.parse("2026-12-12T19:00:00Z");

test("busy players become due sooner without forcing quiet players on every pass", () => {
  assert.equal(refreshIntervalMs(3, 3), 30 * minute);
  assert.equal(refreshIntervalMs(1, 1), 90 * minute);
  assert.equal(refreshIntervalMs(0, 3), 90 * minute);
  assert.equal(refreshIntervalMs(0, 1), 180 * minute);
  assert.equal(refreshIntervalMs(0, 0, 1), 360 * minute);
  assert.equal(refreshIntervalMs(0, 0, 0), 24 * 60 * minute);
  assert.equal(refreshDueScore(now - 29 * minute, 3, 3, now) < 1, true);
  assert.equal(refreshDueScore(now - 31 * minute, 3, 3, now) > 1, true);
  assert.equal(refreshDueScore(now - 31 * minute, 0, 0, now) < 1, true);
});

test("overdue quiet players can outrank recently refreshed busy players", () => {
  const quiet = refreshDueScore(now - 12 * 60 * minute, 0, 0, now, 1);
  const busy = refreshDueScore(now - 35 * minute, 4, 4, now);
  assert.ok(quiet > busy);
  assert.equal(refreshDueScore(undefined, 0, 0, now), Number.MAX_SAFE_INTEGER);
});
