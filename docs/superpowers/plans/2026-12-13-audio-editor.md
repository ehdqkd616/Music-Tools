# 음원 편집기 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 거의 모든 오디오/녹음 파일을 올려 브라우저에서 자르기·페이드·공백·길이 맞추기 등을 하고, 서버가 원본 품질로 렌더링한 새 파일을 받는 `/edit` 편집기.

**Architecture:** 브라우저는 세그먼트 목록 + 전역 설정(편집 문서)만 만들고, 원본을 그 목록대로 건너뛰며 미리듣기한다. 최종 렌더는 dsp 워커(numpy + soundfile + rubberband + ffmpeg)가 한다. 업로드는 MIME 검사 실패 시 ffprobe format_name으로 형식을 판정한다.

**Tech Stack:** FastAPI, Celery(dsp 큐), numpy/soundfile/pyloudnorm, ffmpeg, rubberband-cli, Next.js 16 + React 19, Canvas 2D, Web Audio.

**Spec:** `docs/superpowers/specs/2026-12-13-audio-editor-design.md`

## Global Constraints
- 세그먼트 ≤ 500, 무음 세그먼트 ≤ 60초, 앞/뒤 공백 각 ≤ 60초, 페이드 인/아웃 각 ≤ 30초, 볼륨 −20…+20 dB, 속도 0.5–2.0, 결과 길이 ≤ 1800초.
- 음량 맞추기 = −14 LUFS, 결과 피크가 −1 dBFS를 넘지 않게 낮춤.
- 저장 형식 값: `original | mp3 | wav | m4a | flac`. 원본 유지 가능: mp3(320k)·wav(16-bit)·flac·m4a(AAC 256k)·ogg(vorbis q6)·opus(160k)·aiff. 그 외 원본 → m4a.
- 편집 결과 Media: `kind="source"`, `source_type="derived"`, `parent_id=None`, lineage `{"op":"edit","from":<원본 id>,...}`, 제목 `"<원제목> (편집)"`.
- 미리듣기 Media: `kind="processed"`, MP3 192k, 캐시 키 `preview:{hash}`.
- 모든 사용자 문구는 한국어.

## Review Focus
1. 선택 구간이 앞 공백/뒤 공백 위에 걸칠 때 — 공백 부분은 무시하고 콘텐츠 부분만 조작해야 함 → Task 4 테스트 `selection over padding`.
2. 모든 콘텐츠를 삭제해 세그먼트가 0개가 될 때 — 삭제 버튼이 막히고(빈 결과 금지) API도 422 → Task 3 `test_rejects_empty`, Task 4 `delete all is refused`.
3. 모노 8 kHz AMR 같은 저샘플레이트·모노 원본 — 렌더가 원본 SR·채널 유지 → Task 2 `test_mono_low_rate_kept`.
4. 페이드 길이가 콘텐츠보다 길 때 — 페이드를 콘텐츠 길이로 잘라 적용, 예외 없음 → Task 2 `test_fade_longer_than_content`.
5. 브라우저가 디코딩 못 하는 형식(AMR/WMA) — 서버 미리듣기 MP3로 자동 대체 → Task 6 수동 E2E(AMR 업로드).

---

### Task 1: 업로드 형식 확장 + 기존 워커 호환

**Files:**
- Create: `services/common/audio_formats.py`, `services/workers/tests/test_audio_formats.py`
- Modify: `services/common/ffprobe.py` (결과에 `format_name` 추가), `services/api/app/routers/upload.py`, `services/common/audio_convert.py`, `services/workers/tasks/separate.py`, `services/workers/tasks/dsp.py`(analyze), `services/api/app/routers/media.py`(EXT_BY_MIME), `apps/web/components/SourceInput.tsx`(accept), `apps/web/lib/errors.ts`

**Interfaces:**
- Produces: `detect_format(magic_mime: str, format_name: str | None, has_audio: bool) -> tuple[str, str] | None` → `(ext, mime)`; `ensure_common(src: str) -> str` (mp3/m4a/wav/flac/aiff 이외면 WAV로 변환한 경로).

- [ ] Step 1: 테스트 — `detect_format("audio/mpeg", "mp3", True) == ("mp3","audio/mpeg")`, `("application/octet-stream","caf",True) -> ("caf","audio/x-caf")`, `("video/x-ms-asf","asf",True) -> ("wma","audio/x-ms-wma")`, `("audio/AMR","amr",True) -> ("amr","audio/amr")`, `("video/mp4","mov,mp4,m4a,3gp,3g2,mj2",True) -> ("m4a","audio/mp4")`, `("audio/ogg","ogg",True) -> ("ogg","audio/ogg")`, `("text/plain", None, False) is None`, 오디오 없는 mp4 → None.
- [ ] Step 2: 실패 확인 — `docker compose run --rm --no-deps worker-dsp sh -c "pip install -q pytest && pytest -q tests"` → ImportError.
- [ ] Step 3: 구현. 기존 4형식 MIME 표는 그대로 우선, 나머지는 format_name 첫 토큰 매핑(ogg, aac, aiff, caf, matroska/webm→webm, asf→wma, amr, mov→m4a, ac3, wv, ape, mp3, wav, flac). upload.py는 probe를 먼저 하고 `detect_format` 사용, 오류문구 "지원하지 않는 오디오 형식입니다."; separate·analyze는 `source.<ext>`로 받아 `ensure_common` 통과.
- [ ] Step 4: 테스트 통과 확인.
- [ ] Step 5: 커밋.

### Task 2: 렌더 코어 (`render_edit`)

**Files:** Create `services/workers/dsp/edit.py`, `services/workers/tests/test_edit.py`

**Interfaces:**
- Produces: `EditSpec`(dict 키: `segments: list[{"type":"source","start":float,"end":float}|{"type":"silence","duration":float}]`, `pad_start, pad_end, fade_in, fade_out, gain_db: float`, `normalize: bool`, `speed: float`); `assemble(audio: np.ndarray[frames, ch], sr: int, spec) -> np.ndarray` (속도 제외 전부); `output_codec(fmt: str, source_ext: str) -> tuple[str, list[str], str]` → `(ext, ffmpeg_args, mime)`.

- [ ] Step 1: 테스트 — 1초 440Hz(sr 8000) 기준: 세그먼트 [0.2–0.5]+[0.7–1.0] → 길이 4800프레임·샘플 일치; silence 0.25 → 2000 0-프레임; pad 0.5/0.5 → 앞뒤 4000 0-프레임; fade_in 0.1 → 첫 샘플 0, 800번째 이후 원본과 같음; fade_out 이 콘텐츠보다 길어도 예외 없음(`test_fade_longer_than_content`); gain −6 dB → 피크 ×0.501; normalize → pyloudnorm 측정 −14±0.5 LUFS 또는 피크 ≤ 0.891; 모노 입력은 모노 유지(`test_mono_low_rate_kept`); `output_codec("original","amr")[0]=="m4a"`, `("original","ogg")[0]=="ogg"`, `("flac","mp3")[0]=="flac"`.
- [ ] Step 2: 실패 확인 (같은 pytest 명령).
- [ ] Step 3: 구현 — 순서: 세그먼트 이어붙이기(샘플 반올림) → 페이드(선형, 콘텐츠 길이로 자름) → 음량 맞추기 → 게인 → 클리핑 방지 없음(사용자 게인 존중, 단 normalize 시엔 피크 −1dBFS 상한) → 공백.
- [ ] Step 4: 통과 확인.
- [ ] Step 5: 커밋.

### Task 3: API + Celery 작업

**Files:** Modify `services/api/app/schemas/process.py`, `services/api/app/routers/process.py`, `services/api/app/job_utils.py`(ETA), `services/api/app/routers/media.py`(파일명 "(편집)"는 제목에 이미 포함 → op edit는 라벨 추가 없음), `services/workers/tasks/dsp.py`, `services/common/cache.py`(`preview_key`), `services/workers/celery_app.py`(라우팅), `apps/web/components/JobProgress.tsx`·`AdminJobList.tsx`(단계 라벨), `apps/web/lib/api-client.ts`, `apps/web/lib/types.ts`.

**Interfaces:**
- `POST /api/v1/process/edit` body `EditRequest{media_id, segments, pad_start=0, pad_end=0, fade_in=0, fade_out=0, gain_db=0, normalize=False, speed=1.0, format="original"}` → `JobCreatedResponse`; 작업 `tasks.edit_audio`(dsp), job type `edit`, 출력 `[media_id]`.
- `POST /api/v1/process/edit-preview` body `{media_id}` → `JobCreatedResponse`(캐시면 succeeded); 작업 `tasks.edit_preview`, type `preview`.
- 프론트: `api.editAudio(body: EditRequestBody)`, `api.editPreview(mediaId)`.

- [ ] Step 1: 검증 테스트(pydantic 모델 단위) — 세그먼트 0개 422(`test_rejects_empty`), 501개 422, 속도 2.5 422, source end ≤ start 422, 결과 길이 1801초 422, 정상 본문 통과. 파일: `services/workers/tests/test_edit_schema.py`(스키마는 `common/edit_spec.py`에 두고 API 스키마가 재사용 → 워커 컨테이너에서도 테스트 가능).
- [ ] Step 2: 실패 확인. Step 3: 구현(세그먼트 end는 원본 길이+0.05 초과 시 400). Step 4: 통과 + 실제 API로 30초 파일 편집 E2E(결과 길이·형식 ffprobe 확인). Step 5: 커밋.

### Task 4: 편집 문서 모델 (TS)

**Files:** Create `apps/web/lib/edit-model.ts`, `apps/web/lib/edit-model.test.ts`; Modify `apps/web/package.json`(`"test": "tsx --test lib/*.test.ts"`, devDep `tsx`).

**Interfaces:**
- `type Segment = {type:"source";start:number;end:number}|{type:"silence";duration:number}`; `type EditDoc = {segments: Segment[]; padStart; padEnd; fadeIn; fadeOut; gainDb; normalize: boolean; speed}`.
- `contentDuration(doc)`, `totalDuration(doc)`(공백 포함, 속도 전), `keepRange(doc, a, b)`, `deleteRange(doc, a, b)`, `silenceRange(doc, a, b)`, `trimToLength(doc, total)`, `locate(doc, t) -> {index, offset} | null`, `toRequest(doc, mediaId, format)`. a/b는 공백 포함 타임라인 좌표.

- [ ] Step 1: 테스트 — 0–10초 문서: delete 2–4 → [0–2, 4–10], 총 8; keep 3–5 → [3–5]; silence 1–2 → [0–1, silence1, 2–10]; padStart 2 상태에서 delete 0–3 → 콘텐츠 0–1 삭제(`selection over padding`); 전체 삭제는 문서 그대로 반환(`delete all is refused`); trimToLength(6) with padEnd 1 → 콘텐츠 5초; 인접 source 세그먼트(끝=시작)는 병합.
- [ ] Step 2–5: 실패 확인 → 구현 → `npm test` 통과 → 커밋.

### Task 5: 편집 화면

**Files:** Create `apps/web/app/edit/page.tsx`, `apps/web/components/editor/Waveform.tsx`, `apps/web/components/editor/useEditPlayer.ts`, `apps/web/lib/peaks.ts`; Modify `apps/web/app/site-header.tsx`("편집"), `apps/web/app/library/page.tsx`("편집" 버튼, derived 라벨 "편집").

**Interfaces:**
- `computePeaks(buf: AudioBuffer, perSecond=100) -> Float32Array`(min/max 교대); `Waveform({doc, peaks, perSecond, playhead, selection, onSelect, onSeek, zoom})`; `useEditPlayer(audioUrl, doc) -> {playing, time, play(from?), pause, seek}`.

- [ ] Step 1: 구현 — 소스 고르기(SourceInput, `?media=`) → mediaUrl → fetch+`OfflineAudioContext(1,1,8000).decodeAudioData`; 실패 시 editPreview 작업 → 그 URL로 재시도. 조작 버튼·숫자 입력·단축키·되돌리기(스택 100)·저장 형식·렌더 후 JobProgress → 다운로드 + 결과 재생 + "계속 편집".
- [ ] Step 2: 확인 — `npm run typecheck`, 별도 컨테이너 `next build` 통과.
- [ ] Step 3: 커밋.

### Task 6: 문서 + 전체 E2E + 배포

- [ ] README·THIRD_PARTY_LICENSES(tsx 개발용) 갱신.
- [ ] worker-dsp·worker-separate 재시작, web 재시작.
- [ ] 공개 사이트 헤드리스 E2E(임시 계정): m4a 업로드 → 2–4초 삭제 + 페이드 + 뒤 공백 → MP3 저장 → 다운로드 길이 확인; AMR 업로드 → 미리듣기 대체 → 원본과 같게(→m4a) 저장. 테스트 데이터 정리.
- [ ] main 커밋·푸쉬.
