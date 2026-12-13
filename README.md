# Studio — 오디오 워크스테이션 (MVP)

> 🔗 **배포 주소:** https://music.hotgarlic.dedyn.io

`오디오_플랫폼_설계서_v1.0.md`의 Phase 1 MVP 범위를 구현한 로컬 개발용 스캐폴딩입니다.
유튜브 URL 또는 파일 업로드 → 보컬/MR 분리 → 키 변경 → 내보내기까지의 파이프라인이 동작합니다.
스튜디오의 "보컬 추출"에서 보컬 전체, 코러스를 뺀 보컬, 코러스를 각각 받을 수 있습니다.
"악기별 분리" 페이지에서는 보컬·드럼·베이스·나머지(4개) 또는 기타·피아노까지(6개, `htdemucs_6s`) 나눠
트랙별 볼륨·솔로로 들어볼 수 있습니다 (재생은 MP3 미리듣기, 다운로드는 원본 WAV).
"채보" 페이지에서는 악기 하나로 연주한 음원(피아노·기타·베이스·노래·현악기·관악기 등)을 MIDI, MusicXML,
PDF 악보로 바꾸고 화면에서 악보를 볼 수 있습니다. 피아노는 전용 모델, 나머지는 Spotify Basic Pitch를 씁니다.
"편집" 페이지에서는 음원·녹음 파일을 파형으로 보며 구간 자르기·삭제·무음 처리, 전체 길이 맞추기(뒷부분 삭제),
페이드 인/아웃, 앞뒤 공백, 볼륨, 음량 맞추기(−14 LUFS), 속도(음정 유지)를 적용해 원본 품질로 새 파일을 만듭니다.
브라우저는 편집 목록을 만들고 그대로 이어 붙인 미리듣기를 재생하며, 최종 파일은 `worker-dsp`가 렌더링합니다(원본은 그대로 남음).

## 이 환경에서 달라진 점

설계서는 GPU(CUDA) 서버 배포를 전제로 하며, 이 저장소는 **로컬 개발 환경(Linux + Docker +
NVIDIA GPU)** 기준으로 조정되어 있습니다.

- **분리 워커는 CUDA(NVIDIA GPU)로 동작합니다.** 호스트에 NVIDIA 드라이버와
  `nvidia-container-toolkit`이 설치되어 있어야 하고, `docker-compose.yml`의
  `worker-separate` 서비스에 GPU 리소스 예약(`deploy.resources.reservations.devices`)이
  걸려 있습니다. CUDA 장비가 없는 머신에서 돌리려면 `.env`의 `DEMUCS_DEVICE=cpu`로 바꾸고
  `services/workers/requirements-separate.txt`의 wheel 인덱스를 `/whl/cpu`로 되돌리세요
  (4분 곡 분리에 GPU 대비 훨씬 오래 걸립니다, 수 분 단위 예상).
- **레지덴셜 프록시가 없습니다.** 유튜브 봇 탐지(§5.1.3)에 취약합니다 — 다운로드가 간헐적으로
  실패할 수 있습니다. `.env`의 `PROXY_URL`에 프록시를 넣으면 사용됩니다.
- **인증/회원 기능은 없습니다.** 설계서상 Phase 2 항목이라 제외했습니다. 사용량 제한은 IP 해시
  기준으로만 동작합니다(§14.1).
- **템포 조절, 4/6스템 분리, 결제, 모바일 앱, 모니터링 스택(Sentry/Prometheus)** 은 Phase 2/3
  항목으로 이번 스캐폴딩에 포함하지 않았습니다.

## 빠른 시작

```bash
cp .env.example .env      # 로컬 개발용 기본값 그대로 사용 가능
docker compose up --build
```

첫 빌드는 `worker-separate` 이미지에서 Demucs `htdemucs`(fast 티어) 모델을 미리 받기 때문에 시간이
좀 걸립니다. `htdemucs_ft`(pro 티어)는 첫 실제 사용 시점에 지연 로딩됩니다.

기동 후:
- 프론트엔드: http://localhost:3000
- API: http://localhost:8000 (`/health`, OpenAPI 문서는 `/docs`)
- MinIO 콘솔: http://localhost:9001 (계정: `minioadmin` / `minioadmin`)

`api` 컨테이너는 시작할 때 `alembic upgrade head`를 자동 실행해 DB 스키마를 만듭니다.

### GUI로 관리하기 (Windows)

터미널 명령이 번거로우면 저장소 루트의 **`Studio 서버 관리.vbs`** 를 더블클릭하세요. 버튼으로
전체/개별 서비스 시작·중지·재시작을 하고, 실시간 로그도 같은 창에서 볼 수 있습니다. 자세한 내용은
[`tools/server-manager/README.md`](tools/server-manager/README.md) 참고.

## 모노레포 구조

```
apps/web/                Next.js 16 프론트엔드
services/api/             FastAPI (라우터 · 스키마 · alembic 마이그레이션)
services/workers/         Celery 워커 (download / separation / dsp)
services/common/          api·workers가 공유하는 DB 모델, 캐시, 스토리지, yt-dlp 설정 등
tools/server-manager/     서버 시작/중지/로그 확인용 Windows GUI
```

`services/common`은 두 이미지(`services/api/Dockerfile`, `services/workers/Dockerfile*`)에
각각 복사되어 들어갑니다 — 별도 pip 패키지로 배포하지 않고 빌드 컨텍스트 공유로 처리합니다.

## 동작 확인 (설계서 §16 Phase 0/1에 해당)

1. `curl http://localhost:8000/health` → `{"status":"ok"}`
2. 프론트엔드에서 짧은 CC 라이선스 유튜브 영상 URL을 넣고 "가져오기" → 곡 정보가 나오는지 확인
   (프록시 없이 실패할 수 있음 — §5.1.3 참고)
3. 짧은 mp3 파일을 업로드 → `studio/[id]` 페이지로 이동 → 자동으로 보컬/MR 분리가 시작되는지 확인
   (CPU라 수 분 소요)
4. 분리가 끝나면 스템 플레이어가 뜨는지, 키 컨트롤로 반음을 조절하고 "적용하고 내보내기"를 눌러
   최종 믹스 다운로드 링크가 나오는지 확인

## 알려진 제약

- 코러스 분리는 `worker-mdx`가 CPU로 처리해 곡 길이의 0.6배 안팎이 걸리고, 4분대 곡 기준 메모리를
  약 3GB 씁니다. 리드와 화음이 겹치는 구간은 일부 섞여 나올 수 있습니다.
- 채보는 `worker-mdx`가 CPU로 처리합니다. 피아노는 곡 길이의 0.7배 안팎이 걸리고 메모리를 약 1.2GB 쓰며,
  다른 악기(Basic Pitch)는 보통 수 초에 끝납니다. 드럼은 채보하지 않고, 여러 줄이 겹치는 현악 합주는
  정확도가 낮습니다.
  MIDI는 연주 그대로이고, 악보는 16분음표 격자에 맞춘 초안입니다 — 4/4박자로 고정되고, 셋잇단음표는
  인식하지 않으며, 양손은 가온 다(C4)를 기준으로 나누고, 한 손에서 동시에 누른 음은 하나의 화음으로
  합칩니다(피아노 외 악기는 한 단 악보). 여러 악기가 섞인 음원은 "악기별 분리"로 먼저 나눈 뒤 트랙을
  채보해야 합니다.
- Rubber Band CLI는 libsndfile 포맷(WAV/AIFF/FLAC)만 읽고 쓸 수 있어, 그 외 포맷은 ffmpeg으로
  WAV 변환 후 처리합니다 (`services/common/audio_convert.py`).
- 업로드는 MP3·WAV·M4A·FLAC 외에 OGG/Opus·AAC·AIFF·CAF·WebM·WMA·AMR·3GP·AC3·WavPack·APE를 받습니다
  (파일 내용으로 판정, `services/common/audio_formats.py`). 브라우저가 직접 못 여는 형식(AMR·WMA 등)은
  편집 화면에서 FLAC 미리듣기(원본과 샘플 단위로 같은 시간축)로 바꿔 보여주고, "원본과 같게" 저장하면
  M4A로 저장됩니다.
- 편집 미리듣기는 브라우저가 편집 결과를 WAV 하나로 만들어 재생합니다(`apps/web/lib/edit-render.ts`).
  디코딩한 원본이 약 256MB 안에 들도록 긴 파일은 미리듣기 샘플레이트를 낮춥니다(15분 스테레오 32kHz,
  1시간 스테레오 8kHz). 저장 파일은 언제나 원본 품질입니다. 음량 맞추기 미리듣기는 샘플 피크 기준이라
  서버(트루 피크)와 아주 조금 다를 수 있습니다. 편집 결과는 최대 30분입니다.
- 편집 저장: 무손실(WAV·FLAC·AIFF)은 원본 비트 깊이(16/24/32비트·float)를 지키고, ALAC·Opus 원본은
  "원본과 같게"에서 같은 코덱으로, 손실 압축(MP3·AAC·Vorbis)은 48kHz 이하 표준 샘플레이트로 저장합니다.
- 편집 저장과 미리듣기 변환은 사용자마다 하루 각각 `DAILY_EDIT_LIMIT`회(기본 100)까지입니다
  (미리듣기 변환은 캐시에 없을 때만 셉니다).
- 테스트: 워커 `docker compose run --rm --no-deps worker-dsp sh -c "pip install -q pytest && pytest -q workers/tests"`,
  API `docker compose run --rm --no-deps -v ./services/api/tests:/srv/tests api sh -c "pip install -q pytest && pytest -q tests"`,
  웹 `npm test` (apps/web, Node 내장 테스트 러너 + tsx).
- `packages/shared-types`에 해당하는 OpenAPI → TypeScript 코드 생성 스텝은 아직 없고,
  `apps/web/lib/types.ts`가 API 스키마를 손으로 맞춰 유지합니다.

## 라이선스

`THIRD_PARTY_LICENSES.md` 참고. 특히 Rubber Band(GPL v2)는 서버 사이드 전용으로만 사용합니다 (§6.1).
