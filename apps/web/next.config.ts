import type { NextConfig } from "next";

// 운영도 `next dev`로 서비스하므로, 공개 도메인에서 오는 개발 리소스(/_next/*) 요청을 허용해야 한다.
// Next 16부터 다른 출처의 요청은 기본 차단 → 허용하지 않으면 화면이 하이드레이션되지 않는다.
const apiBase = process.env.NEXT_PUBLIC_API_BASE;
const publicHost = apiBase ? new URL(apiBase).hostname : undefined;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  output: "standalone",
  allowedDevOrigins: publicHost && publicHost !== "localhost" ? [publicHost] : [],
  // next dev가 AGENTS.md를 자동 생성하지 않도록 끔
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default nextConfig;
