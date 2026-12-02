import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";

const file = path.join(os.tmpdir(), "guest-" + randomUUID() + ".sqlite");
Object.assign(process.env, { SQLITE_FILE: file, APP_EDITION: "school", DATABASE_URL: "", POSTGRES_URL: "",
  USE_POSTGRES: "false", JWT_SECRET: "unit-test-secret-01234567890123456789", SCHOOL_GUEST_LIMIT: "2",
  SCHOOL_GUEST_NEW_PER_IP_HOUR: "1", SCHOOL_GUEST_DAILY_REQUESTS: "3", TURNSTILE_SECRET_KEY: "" });
const { initSchoolGuest, schoolGuestRouter, schoolChatAccess } = await import("../schoolGuest.js");
const { parseSchoolGuestVisitorId, resolveClientIp, signSchoolGuestToken } = await import("../auth.js");
const { beginBillableOperation, completeBillableOperation, failBillableOperation } = await import("../billing.js");
const {
  createUserRecord,
  getSqliteDb,
  getUserChatSessions,
  initDatabase,
  migrateUserChatSessions,
  saveUserChatSessions,
} = await import("../db.js");

test("school guest HTTP admission, retry, concurrency, refund and persisted exhaustion", async t => {
  await initDatabase();
  await initSchoolGuest();
  const db = await getSqliteDb();
  let calls = 0;
  let release;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  const rejectAccount = (_req, res) => res.sendStatus(401);
  const app = express().use(express.json()).use("/guest", schoolGuestRouter());
  app.post("/search", schoolChatAccess(rejectAccount, { search: true }), async (req, res) => {
    const userId = req.auth.userId;
    const idempotencyKey = req.get("Idempotency-Key");
    const { operation, replayed } = await beginBillableOperation({ userId, operationType: "search",
      idempotencyKey, request: req.body, allowZeroBalance: true });
    if (!replayed) {
      calls++;
      const key = { operationId: operation.id, leaseToken: operation.leaseToken, userId };
      if (calls === 1) { entered(); await new Promise(resolve => { release = resolve; }); }
      if (calls === 2) {
        await failBillableOperation({ ...key, errorCode: "unavailable" });
        return res.sendStatus(503);
      }
      await completeBillableOperation({ ...key, costUnits: 0, result: { synthesis: req.body.query } });
    }
    res.json({ ok: true });
  });
  const server = await new Promise(resolve => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(file, { force: true });
  });
  const url = "http://127.0.0.1:" + server.address().port + "/guest";
  const cookie = async () => (await fetch(url + "/status")).headers.getSetCookie().at(-1).split(";")[0];
  const visitor = await cookie();
  const status = async () => (await fetch(url + "/status", { headers: { Cookie: visitor } })).json();
  const ask = (id, q, identity = visitor, network = "campus") => fetch(url.replace("/guest", "/search"), { method: "POST",
    headers: { Cookie: identity, "Content-Type": "application/json", "Idempotency-Key": id, "X-Forwarded-For": network },
    body: JSON.stringify({ query: q }) });
  const first = randomUUID();
  const next = randomUUID();
  const pending = ask(first, "one");
  await started;
  assert.equal((await ask(next, "two")).status, 429);
  release();
  assert.equal((await pending).status, 200);
  assert.equal((await status()).remaining, 1);
  assert.equal((await ask(first, "one")).status, 200);
  assert.equal((await status()).remaining, 1);
  assert.equal((await ask(next, "two")).status, 429);
  assert.equal((await ask(next, "two", await cookie())).status, 401);
  await db.run("UPDATE school_guest_questions SET started=started-11000");
  assert.equal((await ask(next, "two")).status, 503);
  await db.run("UPDATE school_guest_questions SET started=started-11000");
  assert.equal((await status()).remaining, 1);
  assert.equal((await ask(next, "two")).status, 200);
  const state = await (await fetch(url + "/status", { headers: { Cookie: visitor } })).json();
  assert.equal(state.remaining, 0);
  assert.equal((await ask(randomUUID(), "three")).status, 401);
  assert.equal((await (await ask(randomUUID(), "other", await cookie(), "other")).json()).error, "今日游客试用名额已用完，请注册或登录后继续。");
  assert.equal(calls, 3);
});

test("resolveClientIp supports single-hop default and multi-hop TRUSTED_PROXY_HOPS consistently", () => {
  const prev = process.env.TRUSTED_PROXY_HOPS;
  try {
    delete process.env.TRUSTED_PROXY_HOPS;
    const req = {
      socket: { remoteAddress: "127.0.0.1" },
      headers: { "x-forwarded-for": "9.9.9.9, 203.0.113.10, 10.0.0.2" },
    };
    assert.equal(resolveClientIp(req), "10.0.0.2");
    process.env.TRUSTED_PROXY_HOPS = "2";
    assert.equal(resolveClientIp(req), "203.0.113.10");
    assert.equal(
      resolveClientIp({ socket: { remoteAddress: "198.51.100.7" }, headers: { "x-forwarded-for": "1.2.3.4" } }),
      "198.51.100.7",
    );
  } finally {
    if (prev === undefined) delete process.env.TRUSTED_PROXY_HOPS;
    else process.env.TRUSTED_PROXY_HOPS = prev;
  }
});

test("migrateUserChatSessions merges school guest history into account and clears guest source", async () => {
  await initDatabase();
  const guestId = "trial-" + randomUUID();
  const targetId = "user-" + randomUUID();
  await createUserRecord(targetId, "migrated_student", "unused-hash");
  await saveUserChatSessions(
    guestId,
    JSON.stringify([{ id: "guest-sess-1", title: "游客试用提问", messages: [{ id: "m1", role: "user", content: "测试问题" }], updatedAt: 1000 }]),
    1000,
    null,
    "school",
  );
  await saveUserChatSessions(
    targetId,
    JSON.stringify([{ id: "acct-sess-1", title: "原有会话", messages: [{ id: "m0", role: "user", content: "老问题" }], updatedAt: 900 }]),
    900,
    null,
    "school",
  );

  const migrated = await migrateUserChatSessions(guestId, targetId, "school");
  assert.equal(migrated.ok, true);
  assert.equal(migrated.migratedCount, 1);

  const targetRow = await getUserChatSessions(targetId, "school");
  const targetSessions = JSON.parse(targetRow.sessionsJson);
  assert.deepEqual(new Set(targetSessions.map((s) => s.id)), new Set(["guest-sess-1", "acct-sess-1"]));

  const guestAfter = await getUserChatSessions(guestId, "school");
  assert.equal(guestAfter, null);
});

test("school guest default allowance is 5 when SCHOOL_GUEST_LIMIT is unset", async (t) => {
  const prev = process.env.SCHOOL_GUEST_LIMIT;
  delete process.env.SCHOOL_GUEST_LIMIT;
  const app = express().use("/guest", schoolGuestRouter());
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(async () => {
    if (prev === undefined) delete process.env.SCHOOL_GUEST_LIMIT;
    else process.env.SCHOOL_GUEST_LIMIT = prev;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/guest/status`);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.remaining, 5);
  assert.match(data.guestToken, /^[\da-f-]{36}\.[\da-f]{64}$/);
  const cookies = res.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /SameSite=Lax/i);
  assert.doesNotMatch(cookies[0], /SameSite=Strict/i);
});

test("school guest supports X-Guest-Token fallback when WebView drops cookies and prioritizes cookie", async (t) => {
  await initDatabase();
  await initSchoolGuest();
  const rejectAccount = (_req, res) => res.status(401).json({ error: "未提供令牌", code: "authentication-required" });
  const app = express().use(express.json()).use("/guest", schoolGuestRouter());
  app.post("/search", schoolChatAccess(rejectAccount, { search: true }), async (req, res) => {
    const userId = req.auth.userId;
    const idempotencyKey = req.get("Idempotency-Key");
    const { operation, replayed } = await beginBillableOperation({
      userId,
      operationType: "search",
      idempotencyKey,
      request: req.body,
      allowZeroBalance: true,
    });
    if (!replayed) {
      await completeBillableOperation({
        operationId: operation.id,
        leaseToken: operation.leaseToken,
        userId,
        costUnits: 0,
        result: { synthesis: req.body.query },
      });
    }
    res.json({ ok: true, userId });
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // 1. HTTPS proxy header sets Secure, HTTP proxy header omits Secure
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const httpsRes = await fetch(`${baseUrl}/guest/status`, { headers: { "X-Forwarded-Proto": "https" } });
    assert.match(httpsRes.headers.getSetCookie()[0], /;\s*Secure/i);
    const httpRes = await fetch(`${baseUrl}/guest/status`, { headers: { "X-Forwarded-Proto": "http" } });
    assert.doesNotMatch(httpRes.headers.getSetCookie()[0], /;\s*Secure/i);
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }

  // 2. Simulate Android WeChat WebView dropping cookies completely: only X-Guest-Token is sent
  const prevDaily = process.env.SCHOOL_GUEST_DAILY_REQUESTS;
  process.env.SCHOOL_GUEST_DAILY_REQUESTS = "20";
  try {
    const statusRes = await fetch(`${baseUrl}/guest/status`);
    const statusData = await statusRes.json();
    const guestToken = statusData.guestToken;
    assert.match(guestToken, /^[\da-f-]{36}\.[\da-f]{64}$/);

    const searchRes = await fetch(`${baseUrl}/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        "X-Guest-Token": guestToken,
        "X-Forwarded-For": "wechat-android-ip",
      },
      body: JSON.stringify({ query: "hello from android wechat" }),
    });
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.equal(searchJson.userId, statusData.scope);

    // Remaining quota persists across reloads via X-Guest-Token alone
    const statusAfter = await (await fetch(`${baseUrl}/guest/status`, {
      headers: { "X-Guest-Token": guestToken },
    })).json();
    assert.equal(statusAfter.scope, statusData.scope);
    assert.equal(statusAfter.remaining, statusData.remaining - 1);

    // 3. Forged X-Guest-Token is rejected with 401
    const forgedRes = await fetch(`${baseUrl}/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": randomUUID(),
        "X-Guest-Token": `${randomUUID()}.${"0".repeat(64)}`,
      },
      body: JSON.stringify({ query: "forged" }),
    });
    assert.equal(forgedRes.status, 401);
  } finally {
    if (prevDaily === undefined) delete process.env.SCHOOL_GUEST_DAILY_REQUESTS;
    else process.env.SCHOOL_GUEST_DAILY_REQUESTS = prevDaily;
  }

  // 4. Cookie takes precedence over X-Guest-Token when both are present
  const cookieVisitor = randomUUID();
  const headerVisitor = randomUUID();
  const resolvedBoth = parseSchoolGuestVisitorId({
    headers: {
      cookie: `cst_school_trial=${signSchoolGuestToken(cookieVisitor)}`,
      "x-guest-token": signSchoolGuestToken(headerVisitor),
    },
  });
  assert.equal(resolvedBoth, cookieVisitor);
  const resolvedHeaderOnly = parseSchoolGuestVisitorId({
    headers: {
      "x-guest-token": signSchoolGuestToken(headerVisitor),
    },
  });
  assert.equal(resolvedHeaderOnly, headerVisitor);
});

test("finance guest has independent 5-question quota and finance/enterprise registrations grant 0 points", async (t) => {
  await initDatabase();
  const prevEdition = process.env.APP_EDITION;
  const prevLimit = process.env.FINANCE_GUEST_LIMIT;
  const prevDaily = process.env.FINANCE_GUEST_DAILY_REQUESTS;
  process.env.APP_EDITION = "finance";
  delete process.env.FINANCE_GUEST_LIMIT;
  process.env.FINANCE_GUEST_DAILY_REQUESTS = "20";
  await initSchoolGuest("finance");

  const rejectAccount = (_req, res) => res.status(401).json({ error: "未提供令牌", code: "authentication-required" });
  const app = express().use(express.json()).use("/guest", schoolGuestRouter());
  app.post("/search", schoolChatAccess(rejectAccount, { search: true }), async (req, res) => {
    const userId = req.auth.userId;
    const idempotencyKey = req.get("Idempotency-Key");
    const { operation, replayed } = await beginBillableOperation({
      userId,
      operationType: "search",
      idempotencyKey,
      request: req.body,
      allowZeroBalance: true,
    });
    if (!replayed) {
      await completeBillableOperation({
        operationId: operation.id,
        leaseToken: operation.leaseToken,
        userId,
        costUnits: 0,
        result: { synthesis: req.body.query },
      });
    }
    res.json({ ok: true, userId });
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(async () => {
    if (prevEdition === undefined) delete process.env.APP_EDITION;
    else process.env.APP_EDITION = prevEdition;
    if (prevLimit === undefined) delete process.env.FINANCE_GUEST_LIMIT;
    else process.env.FINANCE_GUEST_LIMIT = prevLimit;
    if (prevDaily === undefined) delete process.env.FINANCE_GUEST_DAILY_REQUESTS;
    else process.env.FINANCE_GUEST_DAILY_REQUESTS = prevDaily;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const statusRes = await fetch(`${baseUrl}/guest/status`);
  assert.equal(statusRes.status, 200);
  const cookies = statusRes.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.match(cookies[0], /^cst_finance_trial=/);
  const statusData = await statusRes.json();
  assert.equal(statusData.remaining, 5);
  assert.match(statusData.scope, /^trial-finance-/);
  assert.match(statusData.guestToken, /^[\da-f-]{36}\.[\da-f]{64}$/);

  // Cross-edition tokens must not validate on finance.
  const schoolToken = signSchoolGuestToken(randomUUID(), "school");
  assert.equal(parseSchoolGuestVisitorId({ headers: { "x-guest-token": schoolToken } }, "finance"), null);

  // Finance guest can complete a question via X-Guest-Token at 0 cost and is stored under edition='finance'.
  const searchRes = await fetch(`${baseUrl}/search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": randomUUID(),
      "X-Guest-Token": statusData.guestToken,
      "X-Forwarded-For": "finance-guest-ip",
    },
    body: JSON.stringify({ query: "finance trial query" }),
  });
  assert.equal(searchRes.status, 200);
  const searchJson = await searchRes.json();
  assert.equal(searchJson.userId, statusData.scope);

  const db = await getSqliteDb();
  const guestRow = await db.get("SELECT id, edition FROM users WHERE id = ?", [statusData.scope]);
  assert.equal(guestRow?.edition, "finance");

  const statusAfter = await (await fetch(`${baseUrl}/guest/status`, {
    headers: { "X-Guest-Token": statusData.guestToken },
  })).json();
  assert.equal(statusAfter.remaining, 4);

  // Finance registration grants 0 points (subscription-based, no point requirement) and migrates guest sessions.
  const financeUserId = `fin-${randomUUID()}`;
  const createdFinance = await createUserRecord(financeUserId, "fin_company", "unused-hash", null, "13700137000");
  assert.equal(createdFinance.balanceUnits, 0);
  const financeWallet = await db.get("SELECT balance_units FROM point_wallets WHERE user_id = ?", [financeUserId]);
  assert.equal(Number(financeWallet.balance_units), 0);
  const financeGrant = await db.get("SELECT COUNT(*) AS count FROM point_ledger WHERE user_id = ? AND entry_type = 'signup_grant'", [financeUserId]);
  assert.equal(Number(financeGrant.count), 0);

  await saveUserChatSessions(
    statusData.scope,
    JSON.stringify([{ id: "fin-guest-sess", title: "金融游客试用", messages: [{ id: "m1", role: "user", content: "q" }], updatedAt: 2000 }]),
    2000,
    null,
    "finance",
  );
  const migrated = await migrateUserChatSessions(statusData.scope, financeUserId, "finance");
  assert.equal(migrated.ok, true);
  assert.equal(migrated.migratedCount, 1);
  const migratedRow = await getUserChatSessions(financeUserId, "finance");
  assert.equal(JSON.parse(migratedRow.sessionsJson)[0].id, "fin-guest-sess");

  // Enterprise registration still grants 0 points.
  process.env.APP_EDITION = "enterprise";
  const enterpriseUserId = `ent-${randomUUID()}`;
  const createdEnterprise = await createUserRecord(enterpriseUserId, "ent_company", "unused-hash", null, "13700137001");
  assert.equal(createdEnterprise.balanceUnits, 0);
  const enterpriseWallet = await db.get("SELECT balance_units FROM point_wallets WHERE user_id = ?", [enterpriseUserId]);
  assert.equal(Number(enterpriseWallet.balance_units), 0);
  const enterpriseGrant = await db.get("SELECT COUNT(*) AS count FROM point_ledger WHERE user_id = ?", [enterpriseUserId]);
  assert.equal(Number(enterpriseGrant.count), 0);
});
