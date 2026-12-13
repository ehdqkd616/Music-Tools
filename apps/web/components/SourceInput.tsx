"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import JobProgress from "@/components/JobProgress";
import UrlInput from "@/components/UrlInput";
import { api, ApiError } from "@/lib/api-client";
import { AUDIO_ACCEPT } from "@/lib/audio-formats";

interface Props {
  // 음원이 서버에 준비되면 호출된다 (업로드 완료, 또는 유튜브 오디오 가져오기 완료).
  onReady: (mediaId: string, title: string | null) => void;
  disabled?: boolean;
  hint?: string;
}

// 유튜브 링크 또는 파일 업로드로 음원을 받아 media id를 넘겨준다.
export default function SourceInput({ onReady, disabled, hint }: Props) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<"fetching" | "uploading" | null>(null);
  const [downloadJobId, setDownloadJobId] = useState<string | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  // JobProgress 콜백 참조를 고정하기 위해 최신 값은 ref로 읽는다.
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  const titleRef = useRef(title);
  titleRef.current = title;

  const handleDownloaded = useCallback((outputs: string[]) => {
    setDownloadJobId(null);
    if (outputs[0]) onReadyRef.current(outputs[0], titleRef.current);
    else setError("유튜브 오디오를 가져오지 못했습니다.");
  }, []);

  const handleDownloadError = useCallback((message: string) => {
    setDownloadJobId(null);
    setError(message);
  }, []);

  async function handleYoutube(url: string) {
    setError(null);
    setBusy("fetching");
    try {
      const info = await api.youtubeInfo(url);
      setTitle(info.title);
      titleRef.current = info.title;
      const job = await api.youtubeExtract(`https://www.youtube.com/watch?v=${info.video_id}`, "audio", "wav");
      if (job.status === "succeeded" && job.cached) {
        const status = await api.jobStatus(job.job_id);
        handleDownloaded(status.output_media ?? []);
      } else {
        setDownloadJobId(job.job_id);
      }
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "유튜브에서 가져오지 못했습니다.");
    } finally {
      setBusy(null);
    }
  }

  async function handleFile(file: File) {
    setError(null);
    setBusy("uploading");
    try {
      const uploaded = await api.upload(file);
      onReadyRef.current(uploaded.media_id, uploaded.title ?? file.name.replace(/\.[^.]+$/, ""));
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "업로드에 실패했습니다.");
    } finally {
      setBusy(null);
    }
  }

  const locked = disabled || busy !== null;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;
  const handleFileRef = useRef(handleFile);
  handleFileRef.current = handleFile;
  const accepting = !downloadJobId;

  // 화면 어디에 파일을 놓아도 올린다 (놓친 파일을 브라우저가 열어 페이지를 벗어나지 않게)
  useEffect(() => {
    if (!accepting) return;
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const onEnter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth++;
      setDragging(true);
    };
    const onLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragging(false);
    };
    const onOver = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = lockedRef.current ? "none" : "copy";
    };
    const onDrop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const file = e.dataTransfer?.files?.[0];
      if (file && !lockedRef.current) void handleFileRef.current(file);
    };
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
      setDragging(false);
    };
  }, [accepting]);

  if (downloadJobId) {
    return (
      <div className="space-y-2">
        {title && <p className="text-sm text-white/70 truncate">🎵 {title}</p>}
        <JobProgress jobId={downloadJobId} onComplete={handleDownloaded} onError={handleDownloadError} />
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <UrlInput onSubmit={(url) => void handleYoutube(url)} loading={busy === "fetching"} />
      <input
        ref={fileInputRef}
        type="file"
        accept={AUDIO_ACCEPT}
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void handleFile(file);
        }}
      />
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={locked}
        className={`w-full rounded-lg border border-dashed px-4 py-6 text-center text-sm transition-colors disabled:opacity-40 ${
          dragging ? "border-accent bg-accent/10 text-white" : "border-white/20 text-white/60 hover:border-white/40"
        }`}
      >
        {busy === "uploading"
          ? "올리는 중…"
          : dragging
            ? "여기에 놓으면 올라가요"
            : "또는 음원·녹음 파일을 여기로 드래그하거나 클릭해서 고르기"}
      </button>
      {hint && <p className="text-xs text-white/50">{hint}</p>}
      {error && <p className="text-sm text-red-400">{error}</p>}
    </div>
  );
}
