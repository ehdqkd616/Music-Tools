import assert from "node:assert/strict";
import { test } from "node:test";

import {
  contentDuration,
  deleteRange,
  initialDoc,
  keepRange,
  locate,
  needsRebuild,
  rangeProblem,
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

test("delete over leading padding removes that padding too", () => {
  const doc = deleteRange({ ...ten(), padStart: 2 }, 0, 3);
  assert.deepEqual(doc.segments, [src(1, 10)]);
  assert.equal(doc.padStart, 0);
});

test("delete inside trailing padding only shrinks the padding", () => {
  const before = { ...ten(), padEnd: 3 }; // timeline 0-13, padding 10-13
  const doc = deleteRange(before, 11, 12);
  assert.equal(doc.segments, before.segments);
  assert.equal(doc.padEnd, 2);
});

test("delete covering padding and all content is refused", () => {
  const doc = { ...ten(), padStart: 1, padEnd: 1 };
  assert.equal(deleteRange(doc, 0, 12), doc);
});

test("keep trims padding to the selected part", () => {
  const doc = keepRange({ ...ten(), padStart: 2, padEnd: 2 }, 1, 5);
  assert.equal(doc.padStart, 1);
  assert.deepEqual(doc.segments, [src(0, 3)]);
  assert.equal(doc.padEnd, 0);
});

test("keep over padding only is refused", () => {
  const doc = { ...ten(), padStart: 2 };
  assert.equal(keepRange(doc, 0, 1.5), doc);
});

test("silence over padding only changes nothing", () => {
  const doc = { ...ten(), padStart: 2 };
  assert.equal(silenceRange(doc, 0, 1.5), doc);
});

test("rangeProblem explains a refused operation", () => {
  const padded = { ...ten(), padStart: 2 };
  assert.equal(rangeProblem(padded, "silence", 0, 1.5), "선택한 곳은 이미 공백이에요.");
  assert.equal(rangeProblem(padded, "keep", 0, 1.5), "선택한 곳에 음원이 없어요.");
  assert.equal(rangeProblem(padded, "delete", 0, 12), "음원을 전부 지울 수는 없어요.");
  assert.equal(rangeProblem(padded, "silence", 2, 12), "음원을 전부 무음으로 바꿀 수는 없어요.");
  const quiet = silenceRange(ten(), 0, 5);
  assert.equal(rangeProblem(quiet, "keep", 1, 4), "선택한 곳에 음원이 없어요.");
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

test("only cuts, padding and fades rebuild the preview", () => {
  const doc = ten();
  for (const next of [{ ...doc, gainDb: -3 }, { ...doc, speed: 1.5 }, { ...doc, normalize: true }]) {
    assert.equal(needsRebuild(doc, next), false);
  }
  for (const next of [deleteRange(doc, 1, 2), { ...doc, padStart: 1 }, { ...doc, padEnd: 1 }, { ...doc, fadeIn: 2 }, { ...doc, fadeOut: 1 }]) {
    assert.equal(needsRebuild(doc, next), true);
  }
});
