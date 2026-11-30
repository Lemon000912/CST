import { APP_EDITION, isGuestEnabledEdition } from "./edition";

const GUEST_TOKEN_KEY = APP_EDITION === "school"
  ? "paper-query-school-guest-token-v1"
  : `paper-query-${APP_EDITION}-guest-token-v1`;
const GUEST_TOKEN_RE = /^[\da-f-]{36}\.[\da-f]{64}$/;

let memoryGuestToken: string | null = null;

function isValidGuestToken(value: unknown): value is string {
  return typeof value === "string" && GUEST_TOKEN_RE.test(value.trim());
}

export function getGuestToken(): string | null {
  if (!isGuestEnabledEdition()) return null;
  if (memoryGuestToken) return memoryGuestToken;
  for (const getStore of [() => localStorage, () => sessionStorage]) {
    try {
      const raw = getStore().getItem(GUEST_TOKEN_KEY);
      if (isValidGuestToken(raw)) {
        memoryGuestToken = raw.trim();
        return memoryGuestToken;
      }
    } catch {
      /* WebView storage may be restricted */
    }
  }
  return null;
}

export function setGuestToken(token: unknown): void {
  if (!isGuestEnabledEdition() || !isValidGuestToken(token)) return;
  const normalized = token.trim();
  memoryGuestToken = normalized;
  try { localStorage.setItem(GUEST_TOKEN_KEY, normalized); } catch { /* ignore */ }
  try { sessionStorage.setItem(GUEST_TOKEN_KEY, normalized); } catch { /* ignore */ }
}

export function guestTokenHeader(): Record<string, string> {
  const token = getGuestToken();
  return token ? { "X-Guest-Token": token } : {};
}

export async function refreshSchoolGuestToken(signal?: AbortSignal): Promise<string | null> {
  if (!isGuestEnabledEdition()) return null;
  try {
    const res = await fetch("/api/v1/guest/status", {
      signal,
      cache: "no-store",
      credentials: "same-origin",
      headers: guestTokenHeader(),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { guestToken?: unknown };
    if (isValidGuestToken(data.guestToken)) {
      setGuestToken(data.guestToken);
      return data.guestToken.trim();
    }
    return getGuestToken();
  } catch {
    return null;
  }
}
