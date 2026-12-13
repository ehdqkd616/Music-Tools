// 브라우저 미리듣기 렌더러 — 편집 문서대로 이어 붙인 결과를 WAV 하나로 만든다.
// 서버(services/workers/dsp/edit.py)와 같은 규칙: 프레임 = round(초 × 샘플레이트), 페이드는 선형 램프,
// 음량 맞추기는 콘텐츠(앞뒤 공백 제외, 페이드 적용, 볼륨 전)의 통합 라우드니스(BS.1770)로 계산한다.
// 볼륨·음량 맞추기 배율과 속도는 재생기(GainNode·playbackRate)가 바로 적용하므로 여기서는 넣지 않는다.

import type { EditDoc } from "./edit-model";

export interface SourceAudio {
  channels: Float32Array[];
  sampleRate: number;
}

export const TARGET_LUFS = -14;
export const PEAK_CEILING_DB = -1;
const SILENCE_LUFS = -70;
const CHUNK = 1 << 14;

// 디코딩한 원본(float32)이 이 정도 메모리 안에 들어오게 미리듣기 샘플레이트를 고른다.
// (예전 파형 전용 디코딩도 1시간 스테레오에 약 230MB를 썼다.) 저장 파일은 언제나 원본 품질이다.
const DECODE_BUDGET_BYTES = 256e6;
const PREVIEW_RATES = [48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
/** 이보다 낮으면 화면에 "미리듣기는 낮은 음질" 안내를 띄운다 */
export const REDUCED_PREVIEW_RATE = 22050;

/** 길이·채널 수를 모르면 업로드 한도(1시간 스테레오)로 가정한다. */
export function previewRate(durationSec: number | null, channels: number | null): number {
  const bytesPerHz = (durationSec ?? 3600) * (channels ?? 2) * 4;
  return PREVIEW_RATES.find((rate) => rate * bytesPerHz <= DECODE_BUDGET_BYTES) ?? PREVIEW_RATES[PREVIEW_RATES.length - 1];
}

const frames = (seconds: number, sr: number) => Math.round(seconds * sr);

type Piece = { from: number; length: number } | { from: null; length: number };

function pieces(src: SourceAudio, doc: EditDoc): Piece[] {
  const sr = src.sampleRate;
  const total = src.channels[0]?.length ?? 0;
  return doc.segments.map((seg) => {
    if (seg.type === "silence") return { from: null, length: frames(seg.duration, sr) };
    const start = Math.min(frames(seg.start, sr), total);
    const end = Math.min(frames(seg.end, sr), total);
    return { from: start, length: Math.max(0, end - start) };
  });
}

/** 콘텐츠(앞뒤 공백 제외)를 페이드까지 적용해 조각 단위로 넘긴다. 넘긴 배열은 다음 조각에서 재사용된다. */
function eachContentChunk(src: SourceAudio, doc: EditDoc, visit: (chunk: Float32Array[], count: number, at: number) => void): number {
  const sr = src.sampleRate;
  const list = pieces(src, doc);
  const n = list.reduce((sum, p) => sum + p.length, 0);
  const fi = Math.min(frames(doc.fadeIn, sr), n);
  const fo = Math.min(frames(doc.fadeOut, sr), n);
  const bufs = src.channels.map(() => new Float32Array(CHUNK));
  let pos = 0;
  for (const piece of list) {
    for (let off = 0; off < piece.length; off += CHUNK) {
      const count = Math.min(CHUNK, piece.length - off);
      src.channels.forEach((data, c) => {
        if (piece.from === null) bufs[c].fill(0, 0, count);
        else bufs[c].set(data.subarray(piece.from + off, piece.from + off + count));
      });
      if (pos < fi || pos + count > n - fo) {
        for (let j = 0; j < count; j++) {
          const i = pos + j;
          let g = 1;
          if (i < fi) g *= fi > 1 ? i / (fi - 1) : 0;
          if (i >= n - fo) g *= fo > 1 ? 1 - (i - (n - fo)) / (fo - 1) : 1;
          if (g !== 1) for (const buf of bufs) buf[j] *= g;
        }
      }
      visit(bufs, count, pos);
      pos += count;
    }
  }
  return n;
}

/** 앞 공백 + 콘텐츠 + 뒤 공백을 16비트 PCM WAV로. */
export function renderPreviewWav(src: SourceAudio, doc: EditDoc): ArrayBuffer {
  const sr = src.sampleRate;
  const ch = src.channels.length;
  const padStart = frames(doc.padStart, sr);
  const n = pieces(src, doc).reduce((sum, p) => sum + p.length, 0);
  const total = padStart + n + frames(doc.padEnd, sr);
  const dataBytes = total * ch * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const ascii = (at: number, s: string) => [...s].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  ascii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, ch, true);
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * ch * 2, true);
  view.setUint16(32, ch * 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, dataBytes, true);

  const out = new Int16Array(buf, 44, total * ch);
  eachContentChunk(src, doc, (chunk, count, at) => {
    for (let c = 0; c < ch; c++) {
      const data = chunk[c];
      let idx = (padStart + at) * ch + c;
      for (let j = 0; j < count; j++, idx += ch) {
        const v = data[j];
        out[idx] = Math.round((v > 1 ? 1 : v < -1 ? -1 : v) * 32767);
      }
    }
  });
  return buf;
}

type Biquad = { b: [number, number, number]; a: [number, number] };

/** BS.1770 K-가중 필터 두 단 (libebur128과 같은 식 — 어떤 샘플레이트에서도 계수를 구한다). */
function kWeighting(sr: number): Biquad[] {
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / sr);
  const Vh = 10 ** (G / 20);
  const Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const shelf: Biquad = {
    b: [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0],
    a: [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0],
  };
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / sr);
  a0 = 1 + K / Q + K * K;
  const highpass: Biquad = { b: [1, -2, 1], a: [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0] };
  return [shelf, highpass];
}

/** 콘텐츠의 통합 라우드니스(LUFS)와 샘플 피크(dBFS). 무음이면 둘 다 null. */
export function measureLoudness(src: SourceAudio, doc: EditDoc): { lufs: number | null; peakDb: number | null } {
  const sr = src.sampleRate;
  const ch = src.channels.length;
  const [s1, s2] = kWeighting(sr);
  const state = Array.from({ length: ch }, () => new Float64Array(4)); // 필터 두 단의 DF2T 상태
  const sub = Math.floor((sr + 5) / 10); // 100ms
  const subEnergy: number[] = []; // 100ms마다 채널 합 평균 제곱
  const acc = new Float64Array(ch);
  let filled = 0;
  let peak = 0;

  eachContentChunk(src, doc, (chunk, count) => {
    let j = 0;
    while (j < count) {
      const take = Math.min(count - j, sub - filled);
      for (let c = 0; c < ch; c++) {
        const data = chunk[c];
        const z = state[c];
        let sum = acc[c];
        for (let k = j; k < j + take; k++) {
          const x = data[k];
          const ax = x < 0 ? -x : x;
          if (ax > peak) peak = ax;
          const y1 = s1.b[0] * x + z[0];
          z[0] = s1.b[1] * x - s1.a[0] * y1 + z[1];
          z[1] = s1.b[2] * x - s1.a[1] * y1;
          const y2 = s2.b[0] * y1 + z[2];
          z[2] = s2.b[1] * y1 - s2.a[0] * y2 + z[3];
          z[3] = s2.b[2] * y1 - s2.a[1] * y2;
          sum += y2 * y2;
        }
        acc[c] = sum;
      }
      filled += take;
      j += take;
      if (filled === sub) {
        let e = 0;
        for (let c = 0; c < ch; c++) e += acc[c] / sub;
        subEnergy.push(e);
        acc.fill(0);
        filled = 0;
      }
    }
  });

  // 400ms 블록, 100ms 간격 (75% 겹침)
  const blocks: number[] = [];
  for (let i = 3; i < subEnergy.length; i++) {
    blocks.push((subEnergy[i] + subEnergy[i - 1] + subEnergy[i - 2] + subEnergy[i - 3]) / 4);
  }
  const loud = (power: number) => -0.691 + 10 * Math.log10(power);
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const absGated = blocks.filter((p) => p > 0 && loud(p) > SILENCE_LUFS);
  if (!absGated.length || peak === 0) return { lufs: null, peakDb: null };
  const relative = loud(mean(absGated)) - 10;
  const gated = absGated.filter((p) => loud(p) > relative);
  const lufs = loud(mean(gated));
  if (lufs <= SILENCE_LUFS) return { lufs: null, peakDb: null };
  return { lufs, peakDb: 20 * Math.log10(peak) };
}

/** 서버 normalize_gain과 같은 식: −14 LUFS로, 단 피크가 −1 dB를 넘지 않게. */
export function normalizeGain(lufs: number | null, peakDb: number | null): number {
  if (lufs === null || peakDb === null) return 1;
  return 10 ** (Math.min(TARGET_LUFS - lufs, PEAK_CEILING_DB - peakDb) / 20);
}
