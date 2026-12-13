"use client";

import { useEffect, useRef, useState } from "react";
import { contentDuration, segmentLength, totalDuration, type EditDoc } from "@/lib/edit-model";
import { peakRange } from "@/lib/peaks";
import { formatTime } from "@/lib/timecode";

export type Selection = { start: number; end: number };

interface Props {
  doc: EditDoc;
  peaks: Float32Array;
  perSecond: number;
  playhead: number;
  selection: Selection | null;
  zoom: number; // 1 = 화면 너비에 전체가 맞게
  onSelect: (selection: Selection | null) => void;
  onSeek: (time: number) => void;
}

const HEIGHT = 160;
const RULER = 18;
const MAX_CANVAS_PX = 30000; // 브라우저 캔버스 최대 크기보다 작게
const CLICK_PX = 4; // 이보다 적게 움직이면 선택이 아니라 클릭(이동)

function fadeGain(doc: EditDoc, contentPos: number, content: number): number {
  let g = 1;
  if (doc.fadeIn > 0 && contentPos < doc.fadeIn) g = Math.min(g, contentPos / doc.fadeIn);
  if (doc.fadeOut > 0 && contentPos > content - doc.fadeOut) g = Math.min(g, (content - contentPos) / doc.fadeOut);
  return Math.max(0, g);
}

function rulerStep(pxPerSec: number): number {
  for (const step of [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]) {
    if (step * pxPerSec >= 70) return step;
  }
  return 1200;
}

export default function Waveform({ doc, peaks, perSecond, playhead, selection, zoom, onSelect, onSeek }: Props) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ startX: number; startT: number } | null>(null);
  const [width, setWidth] = useState(0);

  const total = totalDuration(doc);
  const canvasWidth = Math.min(MAX_CANVAS_PX, Math.max(1, Math.round(width * zoom)));
  const pxPerSec = total > 0 ? canvasWidth / total : 1;

  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const observer = new ResizeObserver(() => setWidth(wrap.clientWidth));
    observer.observe(wrap);
    setWidth(wrap.clientWidth);
    return () => observer.disconnect();
  }, []);

  // 파형·선택·재생 위치 그리기
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || width === 0) return;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = canvasWidth * dpr;
    canvas.height = HEIGHT * dpr;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvasWidth, HEIGHT);

    const top = RULER;
    const mid = top + (HEIGHT - top) / 2;
    const half = (HEIGHT - top) / 2 - 2;
    const content = contentDuration(doc);
    const gain = Math.pow(10, doc.gainDb / 20);

    // 앞뒤 공백 영역
    ctx.fillStyle = "rgba(255,255,255,0.04)";
    ctx.fillRect(0, top, doc.padStart * pxPerSec, HEIGHT - top);
    ctx.fillRect((total - doc.padEnd) * pxPerSec, top, doc.padEnd * pxPerSec, HEIGHT - top);

    // 세그먼트별로 픽셀을 채운다
    ctx.fillStyle = "#6ee7b7";
    let segStart = doc.padStart;
    let contentStart = 0;
    for (const seg of doc.segments) {
      const len = segmentLength(seg);
      const x0 = Math.floor(segStart * pxPerSec);
      const x1 = Math.ceil((segStart + len) * pxPerSec);
      if (seg.type === "source") {
        for (let x = x0; x < x1; x++) {
          const t0 = Math.max(0, x / pxPerSec - segStart);
          const t1 = Math.min(len, (x + 1) / pxPerSec - segStart);
          if (t1 <= t0) continue;
          const [min, max] = peakRange(peaks, perSecond, seg.start + t0, seg.start + t1);
          const scale = gain * fadeGain(doc, contentStart + (t0 + t1) / 2, content);
          const yTop = mid - Math.min(1, max * scale) * half;
          const yBottom = mid - Math.max(-1, min * scale) * half;
          ctx.fillRect(x, yTop, 1, Math.max(1, yBottom - yTop));
        }
      } else {
        ctx.fillStyle = "rgba(255,255,255,0.08)";
        ctx.fillRect(x0, top, x1 - x0, HEIGHT - top);
        ctx.fillStyle = "#6ee7b7";
      }
      // 자른 자리 표시
      if (segStart > doc.padStart) {
        ctx.fillStyle = "rgba(251,191,36,0.8)";
        ctx.fillRect(x0, top, 1, HEIGHT - top);
        ctx.fillStyle = "#6ee7b7";
      }
      segStart += len;
      contentStart += len;
    }

    // 가운데 선
    ctx.fillStyle = "rgba(255,255,255,0.15)";
    ctx.fillRect(0, mid, canvasWidth, 1);

    // 눈금
    const step = rulerStep(pxPerSec);
    ctx.fillStyle = "rgba(255,255,255,0.45)";
    ctx.font = "10px sans-serif";
    for (let t = 0; t <= total; t += step) {
      const x = Math.round(t * pxPerSec);
      ctx.fillRect(x, 0, 1, 5);
      ctx.fillText(formatTime(t).replace(/\.0$/, ""), x + 3, 12);
    }

    // 선택 구간
    if (selection) {
      const sx = selection.start * pxPerSec;
      ctx.fillStyle = "rgba(96,165,250,0.25)";
      ctx.fillRect(sx, top, (selection.end - selection.start) * pxPerSec, HEIGHT - top);
      ctx.fillStyle = "rgba(96,165,250,0.9)";
      ctx.fillRect(sx, top, 1, HEIGHT - top);
      ctx.fillRect(selection.end * pxPerSec, top, 1, HEIGHT - top);
    }

  }, [doc, peaks, perSecond, selection, canvasWidth, pxPerSec, total, width]);

  // 재생 위치가 화면 밖으로 나가면 따라간다 (확대했을 때)
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap || zoom <= 1) return;
    const x = playhead * pxPerSec;
    if (x < wrap.scrollLeft || x > wrap.scrollLeft + wrap.clientWidth - 20) {
      wrap.scrollLeft = Math.max(0, x - wrap.clientWidth * 0.2);
    }
  }, [playhead, pxPerSec, zoom]);

  function timeAt(clientX: number): number {
    const rect = canvasRef.current!.getBoundingClientRect();
    return Math.min(total, Math.max(0, (clientX - rect.left) / pxPerSec));
  }

  return (
    <div ref={wrapRef} className="w-full overflow-x-auto rounded-lg bg-black/40 select-none">
      <div className="relative" style={{ width: canvasWidth, height: HEIGHT }}>
      <canvas
        ref={canvasRef}
        style={{ width: canvasWidth, height: HEIGHT, touchAction: "none", display: "block", cursor: "text" }}
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId);
          dragRef.current = { startX: e.clientX, startT: timeAt(e.clientX) };
        }}
        onPointerMove={(e) => {
          const drag = dragRef.current;
          if (!drag || Math.abs(e.clientX - drag.startX) < CLICK_PX) return;
          const t = timeAt(e.clientX);
          onSelect({ start: Math.min(drag.startT, t), end: Math.max(drag.startT, t) });
        }}
        onPointerUp={(e) => {
          const drag = dragRef.current;
          dragRef.current = null;
          if (drag && Math.abs(e.clientX - drag.startX) < CLICK_PX) {
            onSelect(null);
            onSeek(drag.startT);
          }
        }}
        onPointerCancel={() => {
          dragRef.current = null;
        }}
      />
      {/* 재생 위치 — 캔버스를 매 프레임 다시 그리지 않도록 따로 둔다 */}
      <div
        className="pointer-events-none absolute top-0 h-full w-0.5 bg-white"
        style={{ transform: `translateX(${Math.round(playhead * pxPerSec)}px)` }}
      />
      </div>
    </div>
  );
}
