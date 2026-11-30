import { randomBytes } from "node:crypto";
import path from "node:path";
import express from "express";
import multer from "multer";

export const TEMP_EXPORT_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const TEMP_EXPORT_MAX_TOTAL_BYTES = 80 * 1024 * 1024;
export const TEMP_EXPORT_MAX_ENTRIES = 40;
export const TEMP_EXPORT_TTL_MS = 10 * 60 * 1000;

const TICKET_RE = /^[A-Za-z0-9_-]{32,64}$/;

const ALLOWED_MIME_BY_EXT = {
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pdf": "application/pdf",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

export function sanitizeTempExportFilename(rawName) {
  const base = path.basename(String(rawName || "").trim());
  const cleaned = base
    .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_")
    .replace(/\s+/g, " ")
    .trim();
  const ext = path.extname(cleaned).toLowerCase();
  if (!ext || !Object.prototype.hasOwnProperty.call(ALLOWED_MIME_BY_EXT, ext)) {
    return null;
  }
  const stem = cleaned.slice(0, cleaned.length - ext.length).replace(/\.+$/, "").trim().slice(0, 100) || "export";
  return {
    filename: `${stem}${ext}`,
    ext,
    contentType: ALLOWED_MIME_BY_EXT[ext],
  };
}

export function buildAttachmentDisposition(filename) {
  const unicodeName = String(filename || "export.txt").replace(/[\x00-\x1f\x7f\\/]/g, "_").slice(0, 140);
  const ext = path.extname(unicodeName).toLowerCase();
  const stem = unicodeName.slice(0, unicodeName.length - ext.length);
  const asciiStem = stem
    .normalize("NFKD")
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\/;=]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 100) || "export";
  const asciiName = `${asciiStem}${ext}`;
  const attrSafe = /^[A-Za-z0-9!#$&+.^_`|~-]$/;
  const encodedName = [...Buffer.from(unicodeName, "utf8")]
    .map((byte) => {
      const ch = String.fromCharCode(byte);
      return attrSafe.test(ch) ? ch : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedName}`;
}

export function createTempExportStore({
  ttlMs = TEMP_EXPORT_TTL_MS,
  maxEntries = TEMP_EXPORT_MAX_ENTRIES,
  maxTotalBytes = TEMP_EXPORT_MAX_TOTAL_BYTES,
  maxFileBytes = TEMP_EXPORT_MAX_FILE_BYTES,
  now = () => Date.now(),
} = {}) {
  const entries = new Map();
  let totalBytes = 0;

  function remove(ticket) {
    const existing = entries.get(ticket);
    if (!existing) return;
    entries.delete(ticket);
    totalBytes = Math.max(0, totalBytes - existing.buffer.length);
  }

  function prune() {
    const current = now();
    for (const [ticket, entry] of entries) {
      if (entry.expiresAt <= current) remove(ticket);
    }
  }

  function put({ filename, buffer, ownerId = "" }) {
    prune();
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return { ok: false, status: 400, error: "导出文件内容为空" };
    }
    if (buffer.length > maxFileBytes) {
      return {
        ok: false,
        status: 413,
        error: `导出文件过大，暂不支持超过 ${Math.round(maxFileBytes / 1024 / 1024)}MB 的微信中转下载`,
      };
    }
    const meta = sanitizeTempExportFilename(filename);
    if (!meta) {
      return { ok: false, status: 400, error: "不支持的导出文件格式" };
    }

    while (entries.size >= maxEntries || (entries.size > 0 && totalBytes + buffer.length > maxTotalBytes)) {
      const oldestKey = entries.keys().next().value;
      if (!oldestKey) break;
      remove(oldestKey);
    }

    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = now() + ttlMs;
    entries.set(ticket, {
      ticket,
      filename: meta.filename,
      contentType: meta.contentType,
      buffer,
      ownerId: String(ownerId || ""),
      expiresAt,
    });
    totalBytes += buffer.length;
    return {
      ok: true,
      ticket,
      filename: meta.filename,
      contentType: meta.contentType,
      expiresAt,
      expiresInSeconds: Math.max(1, Math.round(ttlMs / 1000)),
    };
  }

  function get(ticket) {
    if (typeof ticket !== "string" || !TICKET_RE.test(ticket)) return null;
    prune();
    const entry = entries.get(ticket);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      remove(ticket);
      return null;
    }
    return entry;
  }

  function stats() {
    prune();
    return { count: entries.size, totalBytes };
  }

  return { put, get, stats, prune };
}

export function createTempExportRouter({
  requireUploadAccess,
  rateLimit,
  basePath = "/api/v1/exports/temp",
  store = createTempExportStore(),
  maxFileBytes = TEMP_EXPORT_MAX_FILE_BYTES,
} = {}) {
  if (typeof requireUploadAccess !== "function") {
    throw new TypeError("requireUploadAccess middleware is required");
  }
  const router = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: maxFileBytes, files: 1 },
  });

  router.post("/", requireUploadAccess, (req, res, next) => {
    if (typeof rateLimit === "function" && !rateLimit(req)) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({ error: "导出请求过于频繁，请稍后再试" });
    }
    upload.single("file")(req, res, (err) => {
      if (err?.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: `导出文件过大，单文件上限 ${Math.round(maxFileBytes / 1024 / 1024)}MB`,
        });
      }
      if (err) {
        return res.status(400).json({ error: err.message || "导出文件上传失败" });
      }
      return next();
    });
  }, (req, res) => {
    const file = req.file;
    if (!file || !Buffer.isBuffer(file.buffer)) {
      return res.status(400).json({ error: "缺少导出文件" });
    }
    // Prefer explicit UTF-8 filename form field to avoid multipart Latin-1 mojibake on Chinese names.
    const explicitName = typeof req.body?.filename === "string" && req.body.filename.trim()
      ? req.body.filename.trim()
      : file.originalname;
    const stored = store.put({
      filename: explicitName,
      buffer: file.buffer,
      ownerId: req.auth?.userId ?? "",
    });
    if (!stored.ok) {
      return res.status(stored.status).json({ error: stored.error });
    }
    const cleanBase = String(basePath || "/api/v1/exports/temp").replace(/\/+$/, "");
    const downloadUrl = `${cleanBase}/${stored.ticket}/${encodeURIComponent(stored.filename)}`;
    res.setHeader("Cache-Control", "no-store");
    return res.status(201).json({
      ticket: stored.ticket,
      filename: stored.filename,
      downloadUrl,
      expiresAt: stored.expiresAt,
      expiresInSeconds: stored.expiresInSeconds,
    });
  });

  function handleDownload(req, res) {
    const entry = store.get(req.params.ticket);
    if (!entry) {
      res.setHeader("Cache-Control", "no-store");
      return res.status(404).type("text/plain; charset=utf-8").send("导出文件不存在或已过期，请返回页面重新导出。");
    }
    res.setHeader("Content-Type", entry.contentType);
    res.setHeader("Content-Disposition", buildAttachmentDisposition(entry.filename));
    res.setHeader("Content-Length", String(entry.buffer.length));
    res.setHeader("Cache-Control", "no-store, private");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.setHeader("Referrer-Policy", "no-referrer");
    if (req.method === "HEAD") {
      return res.status(200).end();
    }
    return res.status(200).send(entry.buffer);
  }

  router.get("/:ticket", handleDownload);
  router.get("/:ticket/:filename", handleDownload);

  return router;
}
