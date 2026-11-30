import { useCallback, useEffect, useState } from "react";
import App from "./App";
import { APP_EDITION, isGuestEnabledEdition } from "./edition";
import LoginScreen from "./LoginScreen";
import { clearAuthSession, getAuthToken } from "./authSession";

export default function AuthGate() {
  const isWechatPreview = import.meta.env.DEV
    && new URLSearchParams(window.location.search).get("wechat_preview") === "1";
  const [token, setToken] = useState<string | null>(() => getAuthToken());
  const [entry, setEntry] = useState<"guest" | "login" | "register">(() => {
    const params = new URLSearchParams(window.location.search);
    return params.has("wechat") || params.has("wechat_error") ? "login" : "guest";
  });
  const [checking, setChecking] = useState(() => Boolean(getAuthToken()));

  useEffect(() => {
    if (!token) {
      setChecking(false);
      return;
    }
    let cancelled = false;
    void fetch("/api/v1/auth/me", {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((res) => {
        if (cancelled) return;
        if (res.status === 401) {
          clearAuthSession();
          setToken(null);
        }
      })
      .catch(() => {
        // 后端暂时不可用时保留会话，让 App 展示具体连接错误。
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  const onLoggedIn = useCallback(() => {
    setChecking(false);
    setToken(getAuthToken());
  }, []);

  const onLogout = useCallback(() => {
    clearAuthSession();
    setEntry("login");
    setToken(null);
  }, []);
  const onGuestLogin = useCallback((register: boolean) => setEntry(register ? "register" : "login"), []);

  if (isWechatPreview) {
    return (
      <LoginScreen
        edition={APP_EDITION}
        onLoggedIn={() => undefined}
      />
    );
  }

  if (checking) {
    return (
      <div className="flex h-[100dvh] items-center justify-center text-sm text-slate-500">
        正在验证登录状态…
      </div>
    );
  }

  const guestSupported = isGuestEnabledEdition(APP_EDITION);
  const guest = !token && guestSupported && entry === "guest";
  if (!token && !guest) {
    return <LoginScreen edition={APP_EDITION} onLoggedIn={onLoggedIn} initialRegister={entry === "register"}
      onGuest={guestSupported ? () => setEntry("guest") : undefined} />;
  }

  return (
    <div className="qp-app-root h-[100dvh] max-h-[100dvh] w-full overflow-hidden">
      <App key={guest ? "guest" : "account"} edition={APP_EDITION}
        onGuestLogin={guest ? onGuestLogin : undefined} onLogout={guest ? undefined : onLogout} />
    </div>
  );
}
