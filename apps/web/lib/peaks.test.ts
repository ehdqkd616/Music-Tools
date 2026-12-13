import assert from "node:assert/strict";
import { test } from "node:test";

import { computePeaks, peakRange } from "./peaks";

test("computePeaks gives min/max per bucket across channels", () => {
  const sr = 1000;
  const left = new Float32Array(sr).fill(0.1);
  const right = new Float32Array(sr).fill(-0.2);
  left[5] = 0.9;
  const peaks = computePeaks([left, right], sr, 100); // 10 samples per bucket
  assert.equal(peaks.length, 200);
  assert.ok(Math.abs(peaks[0] - -0.2) < 1e-6 && Math.abs(peaks[1] - 0.9) < 1e-6);
  assert.ok(Math.abs(peaks[2] - -0.2) < 1e-6 && Math.abs(peaks[3] - 0.1) < 1e-6);
});

test("peakRange returns min/max over a source time range", () => {
  const sr = 1000;
  const mono = new Float32Array(sr);
  mono[500] = -0.7;
  mono[520] = 0.4;
  const peaks = computePeaks([mono], sr, 100);
  assert.deepEqual(peakRange(peaks, 100, 0.49, 0.53).map((v) => Math.round(v * 10) / 10), [-0.7, 0.4]);
  assert.deepEqual(peakRange(peaks, 100, 2, 3), [0, 0]); // 범위 밖
});
