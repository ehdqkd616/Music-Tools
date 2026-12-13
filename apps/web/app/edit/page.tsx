"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import JobProgress from "@/components/JobProgress";
import SourceInput from "@/components/SourceInput";
import Waveform, { type Selection } from "@/components/editor/Waveform";
import { useEditPlayer } from "@/components/editor/useEditPlayer";
import { api, ApiError, triggerDownload } from "@/lib/api-client";
import { AUDIO_FORMATS_LABEL } from "@/lib/audio-formats";
import { useAuth } from "@/lib/auth-context";
import {
  contentDuration,
  deleteRange,
  initialDoc,
  keepRange,
  rangeProblem,
  resultDuration,
  silenceRange,
  toRequest,
  totalDuration,
  trimToLength,
  type EditDoc,
  type RangeOp,
} from "@/lib/edit-model";
import { previewRate, REDUCED_PREVIEW_RATE, type SourceAudio } from "@/lib/edit-render";
import { computePeaks } from "@/lib/peaks";
import { formatTime, parseTime } from "@/lib/timecode";
import type { EditFormat, MediaUrlResponse } from "@/lib/types";

const PEAKS_PER_SEC = 100;
const HISTORY_LIMIT = 100;
const MAX_ZOOM = 64;
// services/workers/dsp/edit.py의 ORIGINAL_KEEPABLE과 같아야 한다
const KEEPABLE_EXT = new Set(["mp3", "wav", "flac", "m4a", "ogg", "aiff"]);

type Phase = "choose" | "loading" | "converting" | "editing";
type History = { past: EditDoc[]; present: EditDoc | null; future: EditDoc[]; lastKey?: string };

type Decoded = { source: SourceAudio; peaks: Float32Array; duration: number };

const RANGE_OPS: Record<RangeOp, (doc: EditDoc, a: number, b: number) => EditDoc> = {
  delete: deleteRange,
  keep: keepRange,
  silence: silenceRange,
};

async function decodeSource(media: MediaUrlResponse): Promise<Decoded> {
  const res = await fetch(media.url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.arrayBuffer();
  // 미리듣기와 파형에 쓸 만큼만 — 긴 파일은 샘플레이트를 낮춰 메모리를 아낀다 (lib/edit-render previewRate)
  const rate = previewRate(media.duration_sec ?? null, media.channels ?? null);
  const audio = await new OfflineAudioContext(1, 1, rate).decodeAudioData(data);
  const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
  return {
    source: { channels, sampleRate: audio.sampleRate },
    peaks: computePeaks(channels, audio.sampleRate, PEAKS_PER_SEC),
    duration: audio.duration,
  };
}

function extensionOf(url: string): string {
  try {
    const path = new URL(url).pathname;
    return path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  } catch {
    return "";
  }
}

function TimeInput({ value, onCommit, label }: { value: number; onCommit: (t: number) => void; label: string }) {
  const [text, setText] = useState(formatTime(value));
  useEffect(() => setText(formatTime(value)), [value]);
  const commit = () => {
    const t = parseTime(text);
    if (t === null) setText(formatTime(value));
    else onCommit(t);
  };
  return (
    <label className="flex items-center gap-1.5 text-xs text-white/60">
      {label}
      <input
        value={text}
        onChange={(e) => setText(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === "Enter" && commit()}
        inputMode="decimal"
        className="w-20 rounded-md bg-white/5 border border-white/10 px-2 py-1 text-sm text-white tabular-nums"
      />
    </label>
  );
}

function Slider(props: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  display: string;
  onChange: (v: number) => void;
}) {
  return (
    <label className="flex items-center gap-3 text-sm">
      <span className="w-24 shrink-0 text-white/70">{props.label}</span>
      <input
        type="range"
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        onChange={(e) => props.onChange(Number(e.target.value))}
        className="flex-1 accent-emerald-300"
      />
      <span className="w-16 text-right tabular-nums text-white/70">{props.display}</span>
    </label>
  );
}

export default function EditPage() {
  const { user, loading: authLoading } = useAuth();
  const autoStartedRef = useRef(false);

  const [phase, setPhase] = useState<Phase>("choose");
  const [mediaId, setMediaId] = useState<string | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [source, setSource] = useState<SourceAudio | null>(null);
  const [sourceExt, setSourceExt] = useState("");
  const [peaks, setPeaks] = useState<Float32Array | null>(null);
  const [previewJobId, setPreviewJobId] = useState<string | null>(null);
  const [hist, setHist] = useState<History>({ past: [], present: null, future: [] });
  const [selection, setSelection] = useState<Selection | null>(null);
  const [zoom, setZoom] = useState(1);
  const [targetLength, setTargetLength] = useState(0);
  const [format, setFormat] = useState<EditFormat>("original");
  const [renderJobId, setRenderJobId] = useState<string | null>(null);
  const [rendering, setRendering] = useState(false);
  const [result, setResult] = useState<{ mediaId: string; url: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const doc = hist.present;
  const player = useEditPlayer(source, doc);
  const currentTotal = doc ? totalDuration(doc) : 0;

  // "전체 길이" 칸은 편집할 때마다 지금 길이로 맞춘다
  useEffect(() => setTargetLength(currentTotal), [currentTotal]);

  const commit = useCallback((next: EditDoc, key?: string) => {
    setHist((h) => {
      if (!h.present || next === h.present) return h;
      if (key && key === h.lastKey) return { ...h, present: next };
      return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: [], lastKey: key };
    });
    setResult(null);
  }, []);

  const undo = useCallback(() => {
    setHist((h) =>
      h.past.length && h.present
        ? { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] }
        : h,
    );
    setSelection(null);
  }, []);

  const redo = useCallback(() => {
    setHist((h) =>
      h.future.length && h.present
        ? { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) }
        : h,
    );
    setSelection(null);
  }, []);

  const openEditor = useCallback((decoded: Decoded) => {
    const fresh = initialDoc(decoded.duration);
    setSource(decoded.source);
    setPeaks(decoded.peaks);
    setHist({ past: [], present: fresh, future: [] });
    setTargetLength(decoded.duration);
    setSelection(null);
    setZoom(1);
    setPhase("editing");
  }, []);

  const openPreview = useCallback(
    async (outputs: string[]) => {
      setPreviewJobId(null);
      try {
        openEditor(await decodeSource(await api.mediaUrl(outputs[0])));
      } catch {
        setError("이 파일은 편집 화면에서 열 수 없어요.");
        setPhase("choose");
      }
    },
    [openEditor],
  );

  const load = useCallback(
    async (id: string, name: string | null) => {
      setMediaId(id);
      setTitle(name);
      setError(null);
      setResult(null);
      setPhase("loading");
      try {
        const media = await api.mediaUrl(id);
        setSourceExt(extensionOf(media.url));
        try {
          openEditor(await decodeSource(media));
          return;
        } catch {
          // 브라우저가 못 여는 형식(AMR·WMA 등) → 서버에서 FLAC 미리듣기를 만든다 (원본과 샘플 단위로 같은 시간축)
        }
        setPhase("converting");
        const job = await api.editPreview(id);
        if (job.status === "succeeded") {
          const status = await api.jobStatus(job.job_id);
          await openPreview(status.output_media ?? []);
        } else {
          setPreviewJobId(job.job_id);
        }
      } catch (e) {
        setError(e instanceof ApiError ? e.message : "파일을 불러오지 못했습니다.");
        setPhase("choose");
      }
    },
    [openEditor, openPreview],
  );

  // 내 작업에서 "편집"으로 들어온 경우 (?media=...)
  useEffect(() => {
    if (authLoading || !user || autoStartedRef.current) return;
    const id = new URLSearchParams(window.location.search).get("media");
    if (!id) return;
    autoStartedRef.current = true;
    void (async () => {
      const item = (await api.library().catch(() => [])).find((it) => it.media_id === id);
      await load(id, item?.title ?? null);
    })();
  }, [authLoading, user, load]);

  // 단축키: Space 재생/정지, Delete 선택 삭제, Ctrl+Z 되돌리기, Ctrl+Shift+Z·Ctrl+Y 다시하기
  useEffect(() => {
    if (phase !== "editing") return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      if (["INPUT", "SELECT", "TEXTAREA", "BUTTON"].includes(target.tagName)) return;
      const mod = e.ctrlKey || e.metaKey;
      if (e.code === "Space") {
        e.preventDefault();
        if (player.playing) player.pause();
        else player.play();
      } else if ((e.key === "Delete" || e.key === "Backspace") && selection && doc) {
        e.preventDefault();
        applyRangeOp("delete");
      } else if (mod && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function applyOp(next: EditDoc, seekTo: number, problem: string) {
    if (!doc) return;
    if (next === doc) {
      setNotice(problem);
      return;
    }
    setNotice(null);
    commit(next);
    setSelection(null);
    player.seek(Math.min(seekTo, totalDuration(next)));
  }

  function applyRangeOp(op: RangeOp) {
    if (!doc || !selection) return;
    const { start, end } = selection;
    applyOp(RANGE_OPS[op](doc, start, end), op === "keep" ? 0 : start, rangeProblem(doc, op, start, end));
  }

  function setField<K extends keyof EditDoc>(key: K, value: EditDoc[K]) {
    if (!doc) return;
    commit({ ...doc, [key]: value }, key);
  }

  async function render() {
    if (!doc || !mediaId) return;
    player.pause();
    setError(null);
    setResult(null);
    setRendering(true);
    try {
      const job = await api.editAudio(toRequest(doc, mediaId, format));
      setRenderJobId(job.job_id);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "편집을 시작하지 못했습니다.");
    } finally {
      setRendering(false);
    }
  }

  const handleRendered = useCallback(async (outputs: string[]) => {
    setRenderJobId(null);
    try {
      const { url } = await api.mediaUrl(outputs[0]);
      setResult({ mediaId: outputs[0], url });
    } catch {
      setError("편집한 파일을 불러오지 못했습니다.");
    }
  }, []);

  const handleJobError = useCallback((message: string) => {
    setRenderJobId(null);
    setPreviewJobId(null);
    setError(message);
  }, []);

  function reset() {
    player.pause();
    setPhase("choose");
    setMediaId(null);
    setTitle(null);
    setSource(null);
    setPeaks(null);
    setHist({ past: [], present: null, future: [] });
    setResult(null);
    setError(null);
    setNotice(null);
    window.history.replaceState(null, "", "/edit");
  }

  if (authLoading) return <p className="text-sm text-white/50">불러오는 중…</p>;

  if (!user) {
    return (
      <div className="space-y-4">
        <h1 className="text-lg font-semibold">로그인이 필요합니다</h1>
        <a href="/login" className="inline-block rounded-md bg-accent text-ink font-medium px-4 py-2 text-sm">
          로그인
        </a>
      </div>
    );
  }

  const content = doc ? contentDuration(doc) : 0;
  const total = doc ? totalDuration(doc) : 0;
  const btn = "rounded-md border border-white/10 hover:border-white/30 px-3 py-1.5 text-sm disabled:opacity-40";
  const originalLabel = KEEPABLE_EXT.has(sourceExt)
    ? `원본과 같게 (${sourceExt.toUpperCase()})`
    : `원본과 같게 (${sourceExt ? sourceExt.toUpperCase() + " → " : ""}M4A로 저장)`;

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-lg font-semibold">음원 편집</h1>
        <p className="text-sm text-white/60 mt-1">
          파형에서 구간을 드래그해 자르고, 페이드·앞뒤 공백·볼륨·속도를 조절해 새 파일로 받을 수 있어요. 원본은 그대로 남아요.
        </p>
      </div>

      {error && <p className="text-sm text-red-400">{error}</p>}

      {phase === "choose" && (
        <SourceInput
          hint={AUDIO_FORMATS_LABEL}
          onReady={(id, name) => void load(id, name)}
        />
      )}

      {phase === "loading" && <p className="text-sm text-white/60">파형을 그리는 중…</p>}

      {phase === "converting" && (
        <div className="space-y-2">
          <p className="text-sm text-white/60">브라우저에서 바로 열 수 없는 형식이라 미리듣기용으로 변환하고 있어요.</p>
          {previewJobId && <JobProgress jobId={previewJobId} onComplete={openPreview} onError={handleJobError} />}
        </div>
      )}

      {phase === "editing" && doc && peaks && (
        <div className="space-y-5">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="text-sm truncate">✂️ {title || "음원"}</p>
            <p className="text-xs text-white/50 tabular-nums">
              {formatTime(player.time)} / {formatTime(total)} · 결과 길이 {formatTime(resultDuration(doc))}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => (player.playing ? player.pause() : player.play())}
              className="rounded-md bg-accent text-ink font-medium px-4 py-1.5 text-sm min-w-20"
            >
              {player.playing ? "⏸ 정지" : "▶ 재생"}
            </button>
            <button onClick={() => player.seek(0)} className={btn} title="처음으로">
              ⏮
            </button>
            <button onClick={undo} disabled={!hist.past.length} className={btn}>
              ↶ 되돌리기
            </button>
            <button onClick={redo} disabled={!hist.future.length} className={btn}>
              ↷ 다시하기
            </button>
            <span className="ml-auto flex items-center gap-1">
              <button onClick={() => setZoom((z) => Math.max(1, z / 2))} disabled={zoom <= 1} className={btn}>
                −
              </button>
              <span className="text-xs text-white/50 w-10 text-center">×{zoom}</span>
              <button onClick={() => setZoom((z) => Math.min(MAX_ZOOM, z * 2))} disabled={zoom >= MAX_ZOOM} className={btn}>
                +
              </button>
            </span>
          </div>

          <Waveform
            doc={doc}
            peaks={peaks}
            perSecond={PEAKS_PER_SEC}
            playhead={player.time}
            selection={selection}
            zoom={zoom}
            onSelect={setSelection}
            onSeek={player.seek}
          />
          {source && source.sampleRate < REDUCED_PREVIEW_RATE && (
            <p className="text-xs text-white/50">긴 파일이라 미리듣기는 낮은 음질로 들려요. 저장하는 파일은 원본 품질이에요.</p>
          )}
          <p className="text-xs text-white/40">
            드래그해서 구간 선택 · 클릭하면 그 위치로 이동 · Space 재생/정지 · Delete 선택 삭제 · Ctrl+Z 되돌리기
          </p>

          <section className="space-y-3 rounded-lg border border-white/10 p-4">
            <h2 className="text-sm font-medium">구간</h2>
            <div className="flex flex-wrap items-center gap-3">
              <TimeInput
                label="시작"
                value={selection?.start ?? 0}
                onCommit={(t) => setSelection({ start: Math.min(t, total), end: Math.max(selection?.end ?? total, Math.min(t, total)) })}
              />
              <TimeInput
                label="끝"
                value={selection?.end ?? 0}
                onCommit={(t) => setSelection({ start: Math.min(selection?.start ?? 0, Math.min(t, total)), end: Math.min(t, total) })}
              />
              {selection && (
                <span className="text-xs text-white/50 tabular-nums">
                  {formatTime(selection.end - selection.start)} 선택됨
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                disabled={!selection}
                onClick={() => selection && player.play(selection.start, selection.end)}
                className={btn}
              >
                ▶ 선택 구간 듣기
              </button>
              <button
                disabled={!selection}
                onClick={() => applyRangeOp("keep")}
                className={btn}
              >
                선택 구간만 남기기
              </button>
              <button
                disabled={!selection}
                onClick={() => applyRangeOp("delete")}
                className={btn}
              >
                선택 구간 삭제
              </button>
              <button
                disabled={!selection}
                onClick={() => applyRangeOp("silence")}
                className={btn}
              >
                선택 구간을 무음으로
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <TimeInput label="전체 길이" value={targetLength} onCommit={setTargetLength} />
              <button
                onClick={() => {
                  if (targetLength >= total) {
                    setNotice("지금 길이보다 짧게 입력해 주세요.");
                    return;
                  }
                  applyOp(
                    trimToLength(doc, targetLength),
                    Math.min(player.time, targetLength),
                    "이 길이로는 음원이 남지 않아요. 앞뒤 공백을 줄이거나 더 길게 입력해 주세요.",
                  );
                }}
                className={btn}
              >
                이 길이로 자르기 (뒷부분 삭제)
              </button>
            </div>
            {notice && <p className="text-xs text-amber-300">{notice}</p>}
          </section>

          <section className="space-y-3 rounded-lg border border-white/10 p-4">
            <h2 className="text-sm font-medium">페이드 · 공백 · 볼륨 · 속도</h2>
            <Slider
              label="페이드 인"
              value={doc.fadeIn}
              min={0}
              max={Math.min(30, content)}
              step={0.1}
              display={`${doc.fadeIn.toFixed(1)}초`}
              onChange={(v) => setField("fadeIn", v)}
            />
            <Slider
              label="페이드 아웃"
              value={doc.fadeOut}
              min={0}
              max={Math.min(30, content)}
              step={0.1}
              display={`${doc.fadeOut.toFixed(1)}초`}
              onChange={(v) => setField("fadeOut", v)}
            />
            <Slider
              label="앞 공백"
              value={doc.padStart}
              min={0}
              max={60}
              step={0.1}
              display={`${doc.padStart.toFixed(1)}초`}
              onChange={(v) => setField("padStart", v)}
            />
            <Slider
              label="뒤 공백"
              value={doc.padEnd}
              min={0}
              max={60}
              step={0.1}
              display={`${doc.padEnd.toFixed(1)}초`}
              onChange={(v) => setField("padEnd", v)}
            />
            <Slider
              label="볼륨"
              value={doc.gainDb}
              min={-20}
              max={20}
              step={0.5}
              display={`${doc.gainDb > 0 ? "+" : ""}${doc.gainDb.toFixed(1)}dB`}
              onChange={(v) => setField("gainDb", v)}
            />
            <Slider
              label="속도"
              value={Math.round(doc.speed * 100)}
              min={50}
              max={200}
              step={5}
              display={`${Math.round(doc.speed * 100)}%`}
              onChange={(v) => setField("speed", v / 100)}
            />
            <label className="flex items-center gap-2 text-sm text-white/80">
              <input
                type="checkbox"
                checked={doc.normalize}
                onChange={(e) => setField("normalize", e.target.checked)}
                className="accent-emerald-300"
              />
              음량 맞추기 <span className="text-xs text-white/40">(스트리밍 기준 −14 LUFS)</span>
            </label>
            <p className="text-xs text-white/40">속도를 바꿔도 음정은 그대로예요.</p>
          </section>

          <section className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm">
                저장 형식
                <select
                  value={format}
                  onChange={(e) => setFormat(e.target.value as EditFormat)}
                  className="rounded-md bg-white/5 border border-white/10 px-2 py-1.5 text-sm"
                >
                  <option value="original">{originalLabel}</option>
                  <option value="mp3">MP3 (320k)</option>
                  <option value="m4a">M4A (AAC 256k)</option>
                  <option value="wav">WAV (무손실)</option>
                  <option value="flac">FLAC (무손실 압축)</option>
                </select>
              </label>
              <button
                onClick={() => void render()}
                disabled={rendering || !!renderJobId}
                className="rounded-md bg-accent text-ink font-medium px-4 py-2 text-sm disabled:opacity-40"
              >
                {rendering ? "시작하는 중…" : "편집한 파일 만들기"}
              </button>
              <button onClick={reset} className="text-sm text-white/50 hover:text-white">
                다른 파일 고르기
              </button>
            </div>

            {renderJobId && <JobProgress jobId={renderJobId} onComplete={handleRendered} onError={handleJobError} />}

            {result && (
              <div className="space-y-3 rounded-lg border border-accent/40 bg-accent/5 p-4">
                <p className="text-sm">편집한 파일이 준비됐어요. 내 작업에도 저장됐어요.</p>
                <audio controls src={result.url} className="w-full" />
                <div className="flex flex-wrap gap-2">
                  <button
                    onClick={() => void triggerDownload(result.mediaId).catch(() => setError("다운로드에 실패했습니다."))}
                    className="rounded-md bg-accent text-ink font-medium px-3 py-1.5 text-sm"
                  >
                    ⬇ 다운로드
                  </button>
                  <a href="/library" className={btn}>
                    내 작업에서 보기
                  </a>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
