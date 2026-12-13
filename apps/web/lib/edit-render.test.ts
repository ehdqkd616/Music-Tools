import assert from "node:assert/strict";
import { test } from "node:test";

import { initialDoc, type EditDoc } from "./edit-model";
import { measureLoudness, normalizeGain, previewRate, renderPreviewWav, type SourceAudio } from "./edit-render";

const src = (start: number, end: number) => ({ type: "source" as const, start, end });

function wavSamples(buf: ArrayBuffer) {
  const view = new DataView(buf);
  const text = (at: number) => String.fromCharCode(...new Uint8Array(buf, at, 4));
  assert.equal(text(0), "RIFF");
  assert.equal(text(8), "WAVE");
  const channels = view.getUint16(22, true);
  const rate = view.getUint32(24, true);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(text(36), "data");
  const size = view.getUint32(40, true);
  assert.equal(buf.byteLength, 44 + size);
  const samples = Array.from(new Int16Array(buf, 44, size / 2), (v) => Math.round((v / 32767) * 100) / 100);
  return { channels, rate, samples };
}

function sine(seconds: number, rate: number, amp: number, freq = 997): Float32Array {
  const out = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

const ramp: SourceAudio = { sampleRate: 10, channels: [Float32Array.from({ length: 10 }, (_, i) => i / 10)] };

test("previewRate keeps short files at full quality and long ones within memory", () => {
  assert.equal(previewRate(60, 2), 48000);
  assert.equal(previewRate(600, 2), 48000);
  assert.equal(previewRate(900, 2), 32000);
  assert.equal(previewRate(1800, 2), 16000);
  assert.equal(previewRate(3600, 2), 8000);
  assert.equal(previewRate(3600, 1), 16000);
  assert.equal(previewRate(null, null), 8000); // 모르면 업로드 한도(1시간 스테레오)로 가정
});

test("preview WAV is padding + chosen source frames + padding", () => {
  const doc: EditDoc = { ...initialDoc(1), segments: [src(0.2, 0.5)], padStart: 0.1, padEnd: 0.2 };
  const wav = wavSamples(renderPreviewWav(ramp, doc));
  assert.equal(wav.channels, 1);
  assert.equal(wav.rate, 10);
  assert.deepEqual(wav.samples, [0, 0.2, 0.3, 0.4, 0, 0]);
});

test("silence segments become zeros between sources", () => {
  const doc: EditDoc = { ...initialDoc(1), segments: [src(0.1, 0.2), { type: "silence", duration: 0.2 }, src(0.5, 0.6)] };
  assert.deepEqual(wavSamples(renderPreviewWav(ramp, doc)).samples, [0.1, 0, 0, 0.5]);
});

test("fades match the server's linear ramps", () => {
  const ones: SourceAudio = { sampleRate: 10, channels: [new Float32Array(5).fill(1)] };
  const doc: EditDoc = { ...initialDoc(0.5), fadeIn: 0.3, fadeOut: 0.2 };
  assert.deepEqual(wavSamples(renderPreviewWav(ones, doc)).samples, [0, 0.5, 1, 1, 0]);
});

test("stereo is interleaved", () => {
  const stereo: SourceAudio = { sampleRate: 10, channels: [new Float32Array([0.1, 0.2]), new Float32Array([-0.1, -0.2])] };
  const wav = wavSamples(renderPreviewWav(stereo, initialDoc(0.2)));
  assert.equal(wav.channels, 2);
  assert.deepEqual(wav.samples, [0.1, -0.1, 0.2, -0.2]);
});

test("full-scale 997 Hz sine in one channel measures -3.01 LUFS", () => {
  const rate = 48000;
  const { lufs, peakDb } = measureLoudness({ sampleRate: rate, channels: [sine(3, rate, 1)] }, initialDoc(3));
  assert.ok(lufs !== null && Math.abs(lufs + 3.01) < 0.05, `got ${lufs}`);
  assert.ok(peakDb !== null && Math.abs(peakDb) < 0.01, `got ${peakDb}`);
});

test("the same sine in both channels measures 0 LUFS at another sample rate", () => {
  const rate = 22050;
  const s = sine(3, rate, 1);
  const { lufs } = measureLoudness({ sampleRate: rate, channels: [s, s] }, initialDoc(3));
  assert.ok(lufs !== null && Math.abs(lufs) < 0.05, `got ${lufs}`);
});

test("quiet parts are gated out like the server's ebur128 (ffmpeg measures -3.2 here)", () => {
  const rate = 48000;
  const loud = sine(4, rate, 1);
  const quiet = sine(4, rate, 0.001);
  const both = new Float32Array(loud.length + quiet.length);
  both.set(loud);
  both.set(quiet, loud.length);
  const { lufs } = measureLoudness({ sampleRate: rate, channels: [both] }, initialDoc(8));
  assert.ok(lufs !== null && Math.abs(lufs + 3.2) < 0.05, `got ${lufs}`);
});

test("silence has no loudness", () => {
  const { lufs, peakDb } = measureLoudness({ sampleRate: 8000, channels: [new Float32Array(16000)] }, initialDoc(2));
  assert.equal(lufs, null);
  assert.equal(peakDb, null);
});

test("normalizeGain targets -14 LUFS without pushing the peak over -1 dB", () => {
  assert.ok(Math.abs(normalizeGain(-20, -10) - 10 ** (6 / 20)) < 1e-9);
  assert.ok(Math.abs(normalizeGain(-20, -3) - 10 ** (2 / 20)) < 1e-9);
  assert.equal(normalizeGain(null, null), 1);
});
