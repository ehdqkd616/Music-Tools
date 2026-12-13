import assert from "node:assert/strict";
import { test } from "node:test";

import { formatTime, parseTime } from "./timecode";

test("formatTime shows m:ss.s", () => {
  assert.equal(formatTime(0), "0:00.0");
  assert.equal(formatTime(65.25), "1:05.3");
  assert.equal(formatTime(3600), "60:00.0");
});

test("parseTime accepts m:ss, m:ss.s and plain seconds", () => {
  assert.equal(parseTime("1:05.5"), 65.5);
  assert.equal(parseTime("2:00"), 120);
  assert.equal(parseTime("42.5"), 42.5);
  assert.equal(parseTime(" 0:07 "), 7);
});

test("parseTime rejects garbage", () => {
  assert.equal(parseTime(""), null);
  assert.equal(parseTime("abc"), null);
  assert.equal(parseTime("1:75"), null);
  assert.equal(parseTime("-3"), null);
});
