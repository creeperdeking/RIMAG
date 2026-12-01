import assert from "node:assert/strict";
import test from "node:test";
import { appendLiveLog, createLiveLogBuffer, MAX_LIVE_LOG_LINES } from "./liveLog.ts";

test("a flood keeps only the newest lines", () => {
  const buffer = createLiveLogBuffer();
  const incoming = Array.from({ length: 100_000 }, (_, i) => `line ${i}`);
  appendLiveLog(buffer, incoming);
  assert.equal(buffer.lines.length, MAX_LIVE_LOG_LINES);
  assert.equal(buffer.lines[0], `line ${100_000 - MAX_LIVE_LOG_LINES}`);
  assert.equal(buffer.lines[buffer.lines.length - 1], "line 99999");
  assert.equal(buffer.dropped, 100_000 - MAX_LIVE_LOG_LINES);
});

test("later lines continue the tail", () => {
  const buffer = createLiveLogBuffer();
  appendLiveLog(buffer, ["a", "b", "c"], 2);
  appendLiveLog(buffer, ["d"], 2);
  assert.deepEqual(buffer.lines, ["c", "d"]);
  assert.equal(buffer.dropped, 2);
});

test("an empty append leaves the buffer", () => {
  const buffer = createLiveLogBuffer();
  appendLiveLog(buffer, ["kept"], 2);
  appendLiveLog(buffer, []);
  assert.deepEqual(buffer.lines, ["kept"]);
  assert.equal(buffer.dropped, 0);
});
