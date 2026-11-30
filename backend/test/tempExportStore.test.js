import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import {
  buildAttachmentDisposition,
  createTempExportRouter,
  createTempExportStore,
  sanitizeTempExportFilename,
} from "../tempExportStore.js";

test("sanitizeTempExportFilename whitelists safe export extensions and rejects active content", () => {
  const md = sanitizeTempExportFilename("../聊天记录:2026.md");
  assert.equal(md.filename, "聊天记录_2026.md");
  assert.equal(md.contentType, "text/markdown; charset=utf-8");

  const docx = sanitizeTempExportFilename("report.DOCX");
  assert.equal(docx.filename, "report.docx");
  assert.equal(docx.contentType, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");

  assert.equal(sanitizeTempExportFilename("evil.html"), null);
  assert.equal(sanitizeTempExportFilename("evil.svg"), null);
  assert.equal(sanitizeTempExportFilename("script.js"), null);
  assert.equal(sanitizeTempExportFilename("noext"), null);

  const disp = buildAttachmentDisposition("犀材探索-对话.md");
  assert.match(disp, /^attachment; filename=".*\.md"; filename\*=UTF-8''/);
});

test("createTempExportStore enforces TTL expiration and capacity limits", () => {
  let clock = 10_000;
  const store = createTempExportStore({
    ttlMs: 1_000,
    maxEntries: 2,
    maxTotalBytes: 10,
    maxFileBytes: 8,
    now: () => clock,
  });

  assert.equal(store.put({ filename: "a.md", buffer: Buffer.alloc(0) }).status, 400);
  assert.equal(store.put({ filename: "a.md", buffer: Buffer.alloc(9) }).status, 413);

  const first = store.put({ filename: "a.md", buffer: Buffer.from("12345") });
  assert.equal(first.ok, true);
  const second = store.put({ filename: "b.md", buffer: Buffer.from("67890") });
  assert.equal(second.ok, true);
  assert.equal(store.stats().count, 2);

  // Adding third evicts oldest due to maxEntries/maxTotalBytes
  const third = store.put({ filename: "c.md", buffer: Buffer.from("abc") });
  assert.equal(third.ok, true);
  assert.equal(store.get(first.ticket), null);
  assert.ok(store.get(second.ticket));
  assert.ok(store.get(third.ticket));

  // Advance past TTL -> entries expire
  clock += 1_500;
  assert.equal(store.get(second.ticket), null);
  assert.equal(store.get(third.ticket), null);
  assert.equal(store.stats().count, 0);
});

test("temp export HTTP router authenticates uploads and serves unauthenticated ticket downloads", async (t) => {
  let clock = 50_000;
  let allowRate = true;
  const store = createTempExportStore({ ttlMs: 5_000, maxFileBytes: 1024, now: () => clock });
  const requireAuth = (req, res, next) => {
    if (req.headers.authorization !== "Bearer valid-token") {
      return res.status(401).json({ error: "未提供令牌" });
    }
    req.auth = { userId: "user-1" };
    return next();
  };

  const app = express();
  app.use(
    "/api/v1/exports/temp",
    createTempExportRouter({
      requireUploadAccess: requireAuth,
      rateLimit: () => allowRate,
      store,
      maxFileBytes: 1024,
    }),
  );

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const base = `http://127.0.0.1:${server.address().port}`;

  // 1. Unauthenticated upload rejected
  const unauthForm = new FormData();
  unauthForm.append("filename", "chat.md");
  unauthForm.append("file", new Blob(["# hello"], { type: "text/markdown" }), "chat.md");
  const unauthRes = await fetch(`${base}/api/v1/exports/temp`, { method: "POST", body: unauthForm });
  assert.equal(unauthRes.status, 401);

  // 2. Authorized upload of Chinese filename succeeds
  const payload = "# 犀材探索\n\n测试导出内容";
  const okForm = new FormData();
  okForm.append("filename", "犀材探索-对话.md");
  okForm.append("file", new Blob([payload], { type: "text/markdown" }), "chat.md");
  const uploadRes = await fetch(`${base}/api/v1/exports/temp`, {
    method: "POST",
    headers: { Authorization: "Bearer valid-token" },
    body: okForm,
  });
  assert.equal(uploadRes.status, 201);
  const meta = await uploadRes.json();
  assert.equal(meta.filename, "犀材探索-对话.md");
  assert.match(meta.downloadUrl, /^\/api\/v1\/exports\/temp\/[A-Za-z0-9_-]{32,64}\//);

  // 3. External browser HEAD + GET without auth succeeds with strict security headers
  const headRes = await fetch(`${base}${meta.downloadUrl}`, { method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-type"), "text/markdown; charset=utf-8");
  assert.equal(headRes.headers.get("x-content-type-options"), "nosniff");
  assert.match(headRes.headers.get("content-disposition") || "", /^attachment;/);

  const getRes = await fetch(`${base}${meta.downloadUrl}`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.headers.get("cache-control"), "no-store, private");
  assert.equal(getRes.headers.get("content-security-policy"), "default-src 'none'; sandbox");
  assert.equal(await getRes.text(), payload);

  // 4. Disallowed file extension rejected
  const badForm = new FormData();
  badForm.append("filename", "payload.html");
  badForm.append("file", new Blob(["<script>alert(1)</script>"]), "payload.html");
  const badRes = await fetch(`${base}/api/v1/exports/temp`, {
    method: "POST",
    headers: { Authorization: "Bearer valid-token" },
    body: badForm,
  });
  assert.equal(badRes.status, 400);

  // 5. Oversized file rejected with 413
  const bigForm = new FormData();
  bigForm.append("filename", "big.txt");
  bigForm.append("file", new Blob(["x".repeat(2048)]), "big.txt");
  const bigRes = await fetch(`${base}/api/v1/exports/temp`, {
    method: "POST",
    headers: { Authorization: "Bearer valid-token" },
    body: bigForm,
  });
  assert.equal(bigRes.status, 413);

  // 6. Rate limit enforced
  allowRate = false;
  const rlForm = new FormData();
  rlForm.append("filename", "rl.md");
  rlForm.append("file", new Blob(["hi"]), "rl.md");
  const rlRes = await fetch(`${base}/api/v1/exports/temp`, {
    method: "POST",
    headers: { Authorization: "Bearer valid-token" },
    body: rlForm,
  });
  assert.equal(rlRes.status, 429);
  allowRate = true;

  // 7. Expired ticket returns 404
  clock += 10_000;
  const expiredRes = await fetch(`${base}${meta.downloadUrl}`);
  assert.equal(expiredRes.status, 404);
});
