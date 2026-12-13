"use client";

import { useAuth } from "@/lib/auth-context";

export default function SiteHeader() {
  const { user, loading, logout } = useAuth();

  return (
    <header className="border-b border-white/10 px-4 sm:px-6 py-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <a href="/" className="font-semibold tracking-tight text-lg whitespace-nowrap">
        Studio
      </a>
      <nav className="text-sm text-white/60 flex flex-wrap items-center gap-x-4 gap-y-2">
        <a href="/stems" className="hover:text-white whitespace-nowrap">
          악기별 분리
        </a>
        <a href="/transcribe" className="hover:text-white whitespace-nowrap">
          채보
        </a>
        <a href="/edit" className="hover:text-white whitespace-nowrap">
          편집
        </a>
        <a href="/library" className="hover:text-white whitespace-nowrap">
          내 작업
        </a>
        <a href="/dmca" className="hover:text-white whitespace-nowrap">
          DMCA
        </a>
        {!loading &&
          (user ? (
            <>
              {user.is_admin && (
                <a href="/admin" className="hover:text-white whitespace-nowrap">
                  관리자 페이지
                </a>
              )}
              <a href="/account" title={user.username} className="hover:text-white whitespace-nowrap">
                내 정보
              </a>
              <button onClick={logout} className="hover:text-white whitespace-nowrap">
                로그아웃
              </button>
            </>
          ) : (
            <>
              <a href="/login" className="hover:text-white whitespace-nowrap">
                로그인
              </a>
              <a href="/signup" className="hover:text-white whitespace-nowrap">
                회원가입
              </a>
            </>
          ))}
      </nav>
    </header>
  );
}
