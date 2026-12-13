"use client";

// 편집 미리듣기 플레이어.
// 편집 문서대로 이어 붙인 결과를 브라우저에서 WAV 하나로 만들어(lib/edit-render) <audio> 하나로 재생한다.
// 구간을 건너뛰며 재생하지 않으므로 이음새가 끊기지 않고, 탭을 숨기거나 화면이 꺼져도 편집된 그대로 들린다.
// 자르기·공백·페이드가 바뀌면 파일을 다시 만들고(잠깐 모아서) 같은 자리에서 이어 재생한다.
// 볼륨과 음량 맞추기(−14 LUFS)는 GainNode, 속도는 playbackRate(+preservesPitch, 음정 유지)로 바로 적용한다.

import { useCallback, useEffect, useRef, useState } from "react";
import { needsRebuild, totalDuration, type EditDoc } from "@/lib/edit-model";
import { measureLoudness, normalizeGain, renderPreviewWav, type SourceAudio } from "@/lib/edit-render";

const REBUILD_DELAY_MS = 150; // 슬라이더를 끄는 동안은 다시 만들지 않고 멈추면 한 번
const UI_INTERVAL_MS = 50;

export function useEditPlayer(source: SourceAudio | null, doc: EditDoc | null) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const gainRef = useRef<GainNode | null>(null);
  const urlRef = useRef<string | null>(null);
  const builtRef = useRef<EditDoc | null>(null); // 지금 재생 중인 파일을 만든 문서
  const measuredRef = useRef<EditDoc | null>(null); // 음량을 잰 문서
  const normGainRef = useRef(1);
  const docRef = useRef(doc);
  const posRef = useRef(0);
  const pendingSeekRef = useRef<number | null>(null);
  const untilRef = useRef<number | null>(null);
  const playingRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const lastUiRef = useRef(0);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);

  docRef.current = doc;

  const applyGain = useCallback(() => {
    const d = docRef.current;
    const ctx = ctxRef.current;
    if (!d || !ctx || !gainRef.current) return;
    const g = 10 ** (d.gainDb / 20) * (d.normalize ? normGainRef.current : 1);
    gainRef.current.gain.setTargetAtTime(g, ctx.currentTime, 0.01);
  }, []);

  const currentPos = useCallback(() => {
    const audio = audioRef.current;
    if (!audio || pendingSeekRef.current !== null || audio.readyState < 1) return posRef.current;
    return audio.currentTime;
  }, []);

  const stop = useCallback(() => {
    posRef.current = currentPos();
    playingRef.current = false;
    setPlaying(false);
    audioRef.current?.pause();
    if (rafRef.current) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    setTime(posRef.current);
  }, [currentPos]);

  // 재생 위치 갱신 + 선택 구간 끝에서 멈추기. 탭이 숨겨지면 rAF가 멈추므로 timeupdate에서도 부른다.
  const follow = useCallback(() => {
    if (!playingRef.current) return;
    posRef.current = currentPos();
    if (untilRef.current !== null && posRef.current >= untilRef.current) {
      audioRef.current?.pause();
      posRef.current = untilRef.current;
      untilRef.current = null;
      playingRef.current = false;
      setPlaying(false);
      setTime(posRef.current);
      return;
    }
    const now = performance.now();
    if (now - lastUiRef.current >= UI_INTERVAL_MS) {
      lastUiRef.current = now;
      setTime(posRef.current);
    }
  }, [currentPos]);

  const tick = useCallback(() => {
    follow();
    if (playingRef.current) rafRef.current = requestAnimationFrame(tick);
  }, [follow]);

  useEffect(() => {
    if (!source) return;
    const audio = new Audio();
    audio.preload = "auto";
    audio.preservesPitch = true;
    const onLoaded = () => {
      const d = docRef.current;
      if (d) {
        audio.defaultPlaybackRate = d.speed;
        audio.playbackRate = d.speed;
      }
      if (pendingSeekRef.current !== null) {
        audio.currentTime = pendingSeekRef.current;
        pendingSeekRef.current = null;
      }
      if (playingRef.current) void audio.play().catch(() => undefined);
    };
    const onEnded = () => {
      if (!playingRef.current) return;
      posRef.current = audio.duration;
      playingRef.current = false;
      setPlaying(false);
      setTime(posRef.current);
    };
    audio.addEventListener("loadedmetadata", onLoaded);
    audio.addEventListener("timeupdate", follow);
    audio.addEventListener("ended", onEnded);
    audioRef.current = audio;
    return () => {
      audio.removeEventListener("loadedmetadata", onLoaded);
      audio.removeEventListener("timeupdate", follow);
      audio.removeEventListener("ended", onEnded);
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audioRef.current = null;
      if (urlRef.current) URL.revokeObjectURL(urlRef.current);
      urlRef.current = null;
      builtRef.current = null;
      measuredRef.current = null;
      pendingSeekRef.current = null;
      posRef.current = 0;
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      playingRef.current = false;
      setPlaying(false);
      void ctxRef.current?.close();
      ctxRef.current = null;
      gainRef.current = null;
    };
  }, [source, follow]);

  // 편집 문서가 바뀌면: 볼륨·속도는 바로, 자르기·공백·페이드는 잠깐 모아서 파일을 다시 만든다
  useEffect(() => {
    const audio = audioRef.current;
    if (!source || !doc || !audio) return;
    audio.defaultPlaybackRate = doc.speed;
    audio.playbackRate = doc.speed;
    applyGain();

    const built = builtRef.current;
    const rebuild = !built || needsRebuild(built, doc);
    const measure = doc.normalize && (rebuild || measuredRef.current !== built);
    if (!rebuild && !measure) return;

    const timer = setTimeout(
      () => {
        if (rebuild) {
          const prev = builtRef.current;
          let pos = currentPos();
          // 앞 공백만 바뀌면 듣던 소리가 그대로 이어지게 같은 만큼 민다
          if (prev && prev.segments === doc.segments) pos += doc.padStart - prev.padStart;
          pos = Math.min(Math.max(0, pos), totalDuration(doc));
          const url = URL.createObjectURL(new Blob([renderPreviewWav(source, doc)], { type: "audio/wav" }));
          const old = urlRef.current;
          urlRef.current = url;
          builtRef.current = doc;
          posRef.current = pos;
          pendingSeekRef.current = pos;
          audio.src = url; // loadedmetadata에서 위치를 잡고, 재생 중이었으면 이어서 재생
          if (old) URL.revokeObjectURL(old);
          setTime(pos);
        }
        if (doc.normalize) {
          const { lufs, peakDb } = measureLoudness(source, doc);
          normGainRef.current = normalizeGain(lufs, peakDb);
          measuredRef.current = builtRef.current;
          applyGain();
        }
      },
      built ? REBUILD_DELAY_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [source, doc, applyGain, currentPos]);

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
    applyGain();
  }, [applyGain]);

  const seek = useCallback((t: number) => {
    const audio = audioRef.current;
    posRef.current = t;
    setTime(t);
    if (!audio) return;
    if (audio.readyState >= 1 && pendingSeekRef.current === null) audio.currentTime = t;
    else pendingSeekRef.current = t;
  }, []);

  const play = useCallback(
    (from?: number, until?: number) => {
      const audio = audioRef.current;
      const d = docRef.current;
      if (!audio || !d) return;
      ensureGraph();
      void ctxRef.current?.resume();
      let start = from ?? currentPos();
      if (start >= totalDuration(d) - 0.05) start = 0; // 끝에서 누르면 처음부터
      untilRef.current = until ?? null;
      seek(start);
      playingRef.current = true;
      setPlaying(true);
      if (audio.readyState >= 1) void audio.play().catch(() => undefined);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(tick);
    },
    [ensureGraph, currentPos, seek, tick],
  );

  return { playing, time, play, pause: stop, seek };
}
