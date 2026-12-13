"use client";

// 편집 문서대로 원본을 "건너뛰며" 재생하는 미리듣기 플레이어.
// 원본 <audio> 하나로 세그먼트 시작점마다 이동하고, 무음·앞뒤 공백 구간은 오디오를 멈춘 채 시계로 진행한다.
// 페이드·볼륨은 GainNode로, 속도는 playbackRate(+preservesPitch, 음정 유지)로 흉내 낸다.
// 음량 맞추기(−14 LUFS)는 서버에서만 계산하므로 미리듣기에는 반영되지 않는다.

import { useCallback, useEffect, useRef, useState } from "react";
import { contentDuration, locate, needsReposition, segmentLength, totalDuration, type EditDoc } from "@/lib/edit-model";

const SEGMENT_END_SLACK = 0.01; // 세그먼트 끝 이만큼 전이면 다음으로 넘어간다
const UI_INTERVAL_MS = 50; // 화면 갱신 주기 (매 프레임 다시 그리지 않게)

type Mode = { kind: "clock" } | { kind: "source"; index: number; timelineStart: number };

function fadeGain(doc: EditDoc, pos: number): number {
  const content = contentDuration(doc);
  const c = pos - doc.padStart;
  let g = 1;
  if (doc.fadeIn > 0 && c < doc.fadeIn) g = Math.min(g, c / doc.fadeIn);
  if (doc.fadeOut > 0 && c > content - doc.fadeOut) g = Math.min(g, (content - c) / doc.fadeOut);
  return Math.max(0, Math.min(1, g)) * Math.pow(10, doc.gainDb / 20);
}

export function useEditPlayer(url: string | null, doc: EditDoc | null) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const docRef = useRef(doc);
  const posRef = useRef(0);
  const untilRef = useRef<number | null>(null);
  const modeRef = useRef<Mode>({ kind: "clock" });
  const lastNowRef = useRef(0);
  const lastUiRef = useRef(0);
  const rafRef = useRef<number | null>(null);
  const playingRef = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);

  docRef.current = doc;

  useEffect(() => {
    if (!url) return;
    const audio = new Audio();
    audio.crossOrigin = "anonymous"; // GainNode로 보내려면 CORS 응답이어야 한다
    audio.preload = "auto";
    audio.src = url;
    audioRef.current = audio;
    return () => {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audioRef.current = null;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      playingRef.current = false;
      setPlaying(false);
      void ctxRef.current?.close();
      ctxRef.current = null;
      gainRef.current = null;
    };
  }, [url]);

  const ensureGraph = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || ctxRef.current) return;
    // iOS: 무음 스위치를 무시하고 소리 나게 (StemPlayer와 같은 처리)
    const nav = navigator as Navigator & { audioSession?: { type: string } };
    if (nav.audioSession) nav.audioSession.type = "playback";
    const ctx = new AudioContext();
    const gain = ctx.createGain();
    ctx.createMediaElementSource(audio).connect(gain).connect(ctx.destination);
    ctxRef.current = ctx;
    gainRef.current = gain;
  }, []);

  const enter = useCallback((pos: number) => {
    const audio = audioRef.current;
    const d = docRef.current;
    if (!audio || !d) return;
    posRef.current = pos;
    const loc = locate(d, pos);
    const seg = loc ? d.segments[loc.index] : null;
    if (loc && seg?.type === "source") {
      modeRef.current = { kind: "source", index: loc.index, timelineStart: pos - loc.offset };
      audio.currentTime = seg.start + loc.offset;
      audio.playbackRate = d.speed;
      audio.preservesPitch = true;
      void audio.play().catch(() => undefined);
    } else {
      modeRef.current = { kind: "clock" };
      audio.pause();
    }
  }, []);

  const stop = useCallback(() => {
    playingRef.current = false;
    setPlaying(false);
    audioRef.current?.pause();
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setTime(posRef.current);
  }, []);

  const tick = useCallback(
    (now: number) => {
      const audio = audioRef.current;
      const d = docRef.current;
      if (!playingRef.current || !audio || !d) return;
      const total = totalDuration(d);
      const mode = modeRef.current;
      const dt = ((now - lastNowRef.current) / 1000) * d.speed;
      lastNowRef.current = now;

      if (mode.kind === "source") {
        const seg = d.segments[mode.index];
        if (!seg || seg.type !== "source") {
          enter(posRef.current);
        } else {
          posRef.current = mode.timelineStart + Math.max(0, audio.currentTime - seg.start);
          if (audio.currentTime >= seg.end - SEGMENT_END_SLACK || audio.ended) {
            enter(mode.timelineStart + segmentLength(seg));
          }
        }
      } else {
        posRef.current += dt;
        const loc = locate(d, posRef.current);
        if (loc && d.segments[loc.index].type === "source") enter(posRef.current);
      }

      const until = untilRef.current ?? total;
      if (posRef.current >= until) {
        posRef.current = Math.min(until, total);
        stop();
        return;
      }

      const ctx = ctxRef.current;
      if (ctx && gainRef.current) gainRef.current.gain.setTargetAtTime(fadeGain(d, posRef.current), ctx.currentTime, 0.01);
      if (now - lastUiRef.current >= UI_INTERVAL_MS) {
        lastUiRef.current = now;
        setTime(posRef.current);
      }
      rafRef.current = requestAnimationFrame(tick);
    },
    [enter, stop],
  );

  const play = useCallback(
    (from?: number, until?: number) => {
      const d = docRef.current;
      if (!audioRef.current || !d) return;
      ensureGraph();
      void ctxRef.current?.resume();
      const total = totalDuration(d);
      let start = from ?? posRef.current;
      if (start >= total - 0.05) start = 0; // 끝에서 누르면 처음부터
      untilRef.current = until ?? null;
      playingRef.current = true;
      setPlaying(true);
      lastNowRef.current = performance.now();
      enter(start);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(tick);
    },
    [ensureGraph, enter, tick],
  );

  const seek = useCallback(
    (t: number) => {
      posRef.current = t;
      setTime(t);
      if (playingRef.current) enter(t);
    },
    [enter],
  );

  // 재생 중에 편집하면 같은 자리에서 새 문서대로 이어서 재생.
  // 볼륨·페이드는 tick의 GainNode가, 속도는 playbackRate가 맡으므로 다시 찾아가지(seek) 않는다.
  const prevDocRef = useRef<EditDoc | null>(null);
  useEffect(() => {
    const prev = prevDocRef.current;
    prevDocRef.current = doc;
    if (!doc) return;
    if (audioRef.current) audioRef.current.playbackRate = doc.speed;
    if (!prev || !needsReposition(prev, doc)) return;
    // 앞 공백만 바뀌면 듣던 소리 위치가 그대로 유지되게 같은 만큼 민다
    if (prev.segments === doc.segments) posRef.current = Math.max(0, posRef.current + doc.padStart - prev.padStart);
    const total = totalDuration(doc);
    if (posRef.current > total) posRef.current = total;
    setTime(posRef.current);
    if (playingRef.current) enter(posRef.current);
  }, [doc, enter]);

  return { playing, time, play, pause: stop, seek };
}
