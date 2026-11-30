import { getAuthToken } from "./authSession";
import { guestTokenHeader } from "./guestToken";

export type ExportDeliveryResult =
  | { mode: "downloaded"; filename: string }
  | {
      mode: "wechat_handoff";
      filename: string;
      downloadUrl: string;
      expiresInSeconds: number;
      textContent?: string;
    };

export function isAndroidWechatBrowser(
  ua = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  return /MicroMessenger/i.test(ua) && /Android/i.test(ua);
}

export function isMobileBrowser(
  ua = typeof navigator !== "undefined" ? navigator.userAgent : "",
): boolean {
  return /Android|iPhone|iPad|iPod|Mobile|MicroMessenger/i.test(ua);
}

export function triggerBlobDownload(filename: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    window.setTimeout(() => {
      a.remove();
    }, 1_000);
    window.setTimeout(() => {
      URL.revokeObjectURL(url);
    }, 60_000);
  }
}

export function triggerUrlNavigation(url: string, filename?: string): void {
  const a = document.createElement("a");
  a.href = url;
  if (filename) a.download = filename;
  a.rel = "noopener";
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    window.setTimeout(() => a.remove(), 1_000);
  }
}

export async function createTempExportDownload(
  filename: string,
  blob: Blob,
): Promise<{ filename: string; downloadUrl: string; expiresInSeconds: number }> {
  const fd = new FormData();
  fd.append("filename", filename);
  fd.append("file", blob, filename);
  const token = getAuthToken();
  const res = await fetch("/api/v1/exports/temp", {
    method: "POST",
    credentials: "same-origin",
    headers: token ? { Authorization: `Bearer ${token}` } : guestTokenHeader(),
    body: fd,
  });
  const data = (await res.json().catch(() => ({}))) as {
    error?: string;
    filename?: string;
    downloadUrl?: string;
    expiresInSeconds?: number;
  };
  if (!res.ok || !data.downloadUrl) {
    throw new Error(data.error || `生成微信下载链接失败（HTTP ${res.status}）`);
  }
  const absoluteUrl = new URL(data.downloadUrl, window.location.origin).toString();
  return {
    filename: data.filename || filename,
    downloadUrl: absoluteUrl,
    expiresInSeconds: Number(data.expiresInSeconds) > 0 ? Number(data.expiresInSeconds) : 600,
  };
}

export async function saveBlobForCurrentBrowser(
  filename: string,
  blob: Blob,
  opts?: { textContent?: string; autoNavigateWechat?: boolean },
): Promise<ExportDeliveryResult> {
  if (isAndroidWechatBrowser()) {
    const temp = await createTempExportDownload(filename, blob);
    if (opts?.autoNavigateWechat) {
      triggerUrlNavigation(temp.downloadUrl, temp.filename);
    }
    return {
      mode: "wechat_handoff",
      filename: temp.filename,
      downloadUrl: temp.downloadUrl,
      expiresInSeconds: temp.expiresInSeconds,
      textContent: opts?.textContent,
    };
  }
  triggerBlobDownload(filename, blob);
  return { mode: "downloaded", filename };
}

export async function copyTextWithFallback(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fallback below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0;";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}
