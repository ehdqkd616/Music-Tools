from functools import lru_cache

from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = "postgresql+psycopg://app:app_pass@localhost:5432/studio"
    redis_url: str = "redis://localhost:6379/0"

    s3_endpoint: str = "http://localhost:9000"
    s3_public_endpoint: str = "http://localhost:9000"
    s3_access_key: str = "minioadmin"
    s3_secret_key: str = "minioadmin"
    s3_bucket: str = "studio-media"
    s3_region: str = "us-east-1"

    cors_origins: str = "http://localhost:3000"

    max_upload_mb: int = 100
    max_upload_duration_sec: int = 900
    max_youtube_duration_sec: int = 1200
    anon_daily_download_limit: int = 10
    anon_daily_separate_limit: int = 2
    daily_edit_limit: int = 100  # 음원 편집 저장 + 미리듣기 변환, 각각 하루 횟수
    media_ttl_hours: int = 24

    proxy_url: str = ""
    cookie_path: str = ""

    demucs_device: str = "cpu"
    demucs_fast_model: str = "htdemucs"
    demucs_hq_model: str = "htdemucs_ft"
    demucs_6s_model: str = "htdemucs_6s"  # 기타·피아노까지 나누는 6스템 모델

    # audio-separator 카라오케 모델 — Demucs 보컬 스템을 리드/코러스로 나눈다.
    karaoke_model: str = "UVR_MDXNET_KARA_2.onnx"
    # 피아노 채보 모델 체크포인트 — worker-mdx 이미지 빌드 때 받아둔다.
    piano_checkpoint: str = "/opt/models/piano_transcription.pth"

    # Password of the shared "admin" account, synced on every API startup.
    admin_password: str = ""

    # 회원가입 시 승인 요청 메일 (비워두면 발송 안 함). Gmail이면 앱 비밀번호를 쓴다.
    admin_notify_emails: str = ""  # 쉼표로 여러 명
    smtp_host: str = "smtp.gmail.com"
    smtp_port: int = 587  # 587=STARTTLS, 465=SSL
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_from: str = ""  # 비우면 smtp_user
    public_web_url: str = "http://localhost:3000"  # 메일 속 "관리자 페이지" 링크용

    @property
    def admin_notify_email_list(self) -> list[str]:
        return [e.strip() for e in self.admin_notify_emails.split(",") if e.strip()]

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
