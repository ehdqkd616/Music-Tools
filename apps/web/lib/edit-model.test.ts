import assert from "node:assert/strict";
import { test } from "node:test";

import {
  contentDuration,
  deleteRange,
  initialDoc,
  keepRange,
  locate,
  needsReposition,
  silenceRange,
  toRequest,
  totalDuration,
  trimToLength,
  type EditDoc,
} from "./edit-model";

const ten = (): EditDoc => initialDoc(10);
const src = (start: number, end: number) => ({ type: "source" as const, start, end });

test("delete removes the selected range", () => {
  const doc = deleteRange(ten(), 2, 4);
  assert.deepEqual(doc.segments, [src(0, 2), src(4, 10)]);
  assert.equal(totalDuration(doc), 8);
});

test("keep leaves only the selected range", () => {
  assert.deepEqual(keepRange(ten(), 3, 5).segments, [src(3, 5)]);
});

test("silence replaces the range with the same length of silence", () => {
  const doc = silenceRange(ten(), 1, 2);
  assert.deepEqual(doc.segments, [src(0, 1), { type: "silence", duration: 1 }, src(2, 10)]);
  assert.equal(contentDuration(doc), 10);
});

test("selection over padding only touches content", () => {
  const doc = deleteRange({ ...ten(), padStart: 2 }, 0, 3);
  assert.deepEqual(doc.segments, [src(1, 10)]);
  assert.equal(doc.padStart, 2);
});

test("delete all is refused", () => {
  const doc = ten();
  assert.equal(deleteRange(doc, 0, 10), doc);
});

test("deleting the only source leaving silence is refused", () => {
  const doc = silenceRange(ten(), 0, 5);
  assert.equal(deleteRange(doc, 5, 10), doc);
});

test("trimToLength cuts the end so the total matches, padding included", () => {
  const doc = trimToLength({ ...ten(), padEnd: 1 }, 6);
  assert.equal(contentDuration(doc), 5);
  assert.equal(totalDuration(doc), 6);
});

test("trimToLength longer than current is a no-op", () => {
  const doc = ten();
  assert.equal(trimToLength(doc, 20), doc);
});

test("adjacent source segments are merged", () => {
  const doc = deleteRange(deleteRange(ten(), 2, 4), 2, 2.0000001);
  assert.deepEqual(deleteRange(keepRange(ten(), 0, 10), 5, 5).segments, [src(0, 10)]);
  assert.equal(doc.segments.length, 2);
});

test("operations across multiple segments", () => {
  const doc = deleteRange(deleteRange(ten(), 2, 4), 1, 3); // content: [0-1][5-10]
  assert.deepEqual(doc.segments, [src(0, 1), src(5, 10)]);
});

test("locate maps timeline time to a segment and offset", () => {
  const doc = { ...deleteRange(ten(), 2, 4), padStart: 1 };
  assert.equal(locate(doc, 0.5), null); // in padding
  assert.deepEqual(locate(doc, 3.5), { index: 1, offset: 0.5 }); // 1s pad + 2s first seg
  assert.equal(locate(doc, 20), null);
});

test("toRequest maps to the API body", () => {
  const doc = { ...ten(), fadeIn: 1.5, gainDb: -3, normalize: true, speed: 1.25 };
  assert.deepEqual(toRequest(doc, "med_1", "mp3"), {
    media_id: "med_1",
    segments: [src(0, 10)],
    pad_start: 0,
    pad_end: 0,
    fade_in: 1.5,
    fade_out: 0,
    gain_db: -3,
    normalize: true,
    speed: 1.25,
    format: "mp3",
  });
});

test("volume, fade, speed and normalize changes do not move playback", () => {
  const doc = ten();
  for (const next of [{ ...doc, gainDb: -3 }, { ...doc, fadeIn: 2 }, { ...doc, fadeOut: 1 }, { ...doc, speed: 1.5 }, { ...doc, normalize: true }, { ...doc, padEnd: 4 }]) {
    assert.equal(needsReposition(doc, next), false);
  }
});

test("cuts and leading padding move playback", () => {
  const doc = ten();
  assert.equal(needsReposition(doc, deleteRange(doc, 1, 2)), true);
  assert.equal(needsReposition(doc, { ...doc, padStart: 1 }), true);
});
