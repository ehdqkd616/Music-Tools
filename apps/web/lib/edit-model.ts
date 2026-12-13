// 음원 편집 문서 — 원본은 건드리지 않고 "원본의 어느 구간을 어떤 순서로 쓸지"만 기록한다.
// 화면 타임라인 = 앞 공백 + 세그먼트들 + 뒤 공백 (속도 변경 전 길이).
// 서버(services/workers/dsp/edit.py)가 같은 문서를 원본 품질로 렌더링한다.

import type { EditFormat, EditRequestBody, EditSegment } from "./types";

export type Segment = EditSegment;

export interface EditDoc {
  segments: Segment[];
  padStart: number;
  padEnd: number;
  fadeIn: number;
  fadeOut: number;
  gainDb: number;
  normalize: boolean;
  speed: number;
}

const EPS = 1e-6;

export function initialDoc(duration: number): EditDoc {
  return {
    segments: [{ type: "source", start: 0, end: duration }],
    padStart: 0,
    padEnd: 0,
    fadeIn: 0,
    fadeOut: 0,
    gainDb: 0,
    normalize: false,
    speed: 1,
  };
}

export function segmentLength(seg: Segment): number {
  return seg.type === "source" ? seg.end - seg.start : seg.duration;
}

export function contentDuration(doc: EditDoc): number {
  return doc.segments.reduce((sum, seg) => sum + segmentLength(seg), 0);
}

/** 앞뒤 공백 포함, 속도 변경 전 길이 */
export function totalDuration(doc: EditDoc): number {
  return doc.padStart + contentDuration(doc) + doc.padEnd;
}

/** 속도까지 반영한 실제 결과 파일 길이 */
export function resultDuration(doc: EditDoc): number {
  return totalDuration(doc) / doc.speed;
}

function slice(seg: Segment, from: number, to: number): Segment {
  return seg.type === "source"
    ? { type: "source", start: seg.start + from, end: seg.start + to }
    : { type: "silence", duration: to - from };
}

/** 콘텐츠 좌표 [a, b)를 기준으로 세그먼트를 앞·가운데·뒤로 나눈다. */
function cut(segments: Segment[], a: number, b: number) {
  const before: Segment[] = [];
  const middle: Segment[] = [];
  const after: Segment[] = [];
  let pos = 0;
  for (const seg of segments) {
    const len = segmentLength(seg);
    const s = pos;
    const e = pos + len;
    pos = e;
    if (a > s) before.push(slice(seg, 0, Math.min(a, e) - s));
    if (b > s && a < e) middle.push(slice(seg, Math.max(a, s) - s, Math.min(b, e) - s));
    if (b < e) after.push(slice(seg, Math.max(b, s) - s, len));
  }
  return { before, middle, after };
}

function tidy(segments: Segment[]): Segment[] {
  const out: Segment[] = [];
  for (const seg of segments) {
    if (segmentLength(seg) <= EPS) continue;
    const prev = out[out.length - 1];
    if (prev?.type === "source" && seg.type === "source" && Math.abs(prev.end - seg.start) <= EPS) {
      out[out.length - 1] = { ...prev, end: seg.end };
    } else if (prev?.type === "silence" && seg.type === "silence") {
      out[out.length - 1] = { type: "silence", duration: prev.duration + seg.duration };
    } else {
      out.push(seg);
    }
  }
  return out;
}

const hasSource = (segments: Segment[]) => segments.some((seg) => seg.type === "source");

export type RangeOp = "delete" | "keep" | "silence";

const overlap = (a: number, b: number, from: number, to: number) => Math.max(0, Math.min(b, to) - Math.max(a, from));

/** 타임라인 좌표(공백 포함) → 콘텐츠 좌표 [ca, cb]와 앞뒤 공백에 걸친 길이. */
function split(doc: EditDoc, a: number, b: number) {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  const content = contentDuration(doc);
  const ca = Math.min(Math.max(lo - doc.padStart, 0), content);
  const cb = Math.min(Math.max(hi - doc.padStart, 0), content);
  const end = doc.padStart + content;
  return { ca, cb, inPadStart: overlap(lo, hi, 0, doc.padStart), inPadEnd: overlap(lo, hi, end, end + doc.padEnd) };
}

/** 구간 조작. 음원이 하나도 안 남거나 바뀌는 게 없으면 같은 문서를 그대로 돌려준다 (이유는 rangeProblem). */
function applyRange(doc: EditDoc, op: RangeOp, a: number, b: number): EditDoc {
  const { ca, cb, inPadStart, inPadEnd } = split(doc, a, b);
  const touchesContent = cb - ca > EPS;
  let next: EditDoc = doc;
  if (op === "delete") {
    if (!touchesContent && inPadStart <= EPS && inPadEnd <= EPS) return doc;
    const parts = cut(doc.segments, ca, cb);
    const segments = touchesContent ? tidy([...parts.before, ...parts.after]) : doc.segments;
    next = { ...doc, segments, padStart: doc.padStart - inPadStart, padEnd: doc.padEnd - inPadEnd };
  } else if (op === "keep") {
    if (!touchesContent) return doc;
    next = { ...doc, segments: tidy(cut(doc.segments, ca, cb).middle), padStart: inPadStart, padEnd: inPadEnd };
  } else {
    if (!touchesContent) return doc;
    const { before, after } = cut(doc.segments, ca, cb);
    next = { ...doc, segments: tidy([...before, { type: "silence", duration: cb - ca }, ...after]) };
  }
  return hasSource(next.segments) ? next : doc;
}

export function deleteRange(doc: EditDoc, a: number, b: number): EditDoc {
  return applyRange(doc, "delete", a, b);
}

export function keepRange(doc: EditDoc, a: number, b: number): EditDoc {
  return applyRange(doc, "keep", a, b);
}

export function silenceRange(doc: EditDoc, a: number, b: number): EditDoc {
  return applyRange(doc, "silence", a, b);
}

/** 조작이 거부됐을 때(같은 문서가 돌아왔을 때) 사용자에게 보여줄 이유. */
export function rangeProblem(doc: EditDoc, op: RangeOp, a: number, b: number): string {
  const { ca, cb } = split(doc, a, b);
  const touchesContent = cb - ca > EPS;
  if (op === "silence") return touchesContent ? "음원을 전부 무음으로 바꿀 수는 없어요." : "선택한 곳은 이미 공백이에요.";
  if (op === "keep") return "선택한 곳에 음원이 없어요.";
  return touchesContent ? "음원을 전부 지울 수는 없어요." : "선택한 곳에 지울 게 없어요.";
}

/** 전체 길이(공백 포함)가 total이 되도록 뒷부분을 잘라낸다. */
export function trimToLength(doc: EditDoc, total: number): EditDoc {
  const target = total - doc.padStart - doc.padEnd;
  if (target >= contentDuration(doc) - EPS || target <= EPS) return doc;
  const segments = tidy(cut(doc.segments, 0, target).middle);
  return hasSource(segments) ? { ...doc, segments } : doc;
}

/** 타임라인 시각 t가 몇 번째 세그먼트의 어디인지. 공백 위거나 끝이면 null. */
export function locate(doc: EditDoc, t: number): { index: number; offset: number } | null {
  let pos = doc.padStart;
  if (t < pos) return null;
  for (let index = 0; index < doc.segments.length; index++) {
    const len = segmentLength(doc.segments[index]);
    if (t < pos + len) return { index, offset: t - pos };
    pos += len;
  }
  return null;
}

/** 미리듣기 파일을 다시 만들어야 하는 변경인지 — 볼륨·음량 맞추기·속도는 재생기에서 바로 적용한다. */
export function needsRebuild(prev: EditDoc, next: EditDoc): boolean {
  return (
    prev.segments !== next.segments ||
    prev.padStart !== next.padStart ||
    prev.padEnd !== next.padEnd ||
    prev.fadeIn !== next.fadeIn ||
    prev.fadeOut !== next.fadeOut
  );
}

export function toRequest(doc: EditDoc, mediaId: string, format: EditFormat): EditRequestBody {
  return {
    media_id: mediaId,
    segments: doc.segments,
    pad_start: doc.padStart,
    pad_end: doc.padEnd,
    fade_in: doc.fadeIn,
    fade_out: doc.fadeOut,
    gain_db: doc.gainDb,
    normalize: doc.normalize,
    speed: doc.speed,
    format,
  };
}
