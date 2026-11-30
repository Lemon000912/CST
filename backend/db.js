import { lockChatOwner, chatDeletions, mergeChatItem, bumpChatRevision } from "./chatSessionStore.js";
import { databaseSearchFastEnabled, searchPapersFast, searchDoiFast } from "./databaseSearchFast.js";
/**
 * db.js
 * 统一数据库访问层：PostgreSQL（优先）或 SQLite（降级）
 */
import pg from "pg";
import crypto from "crypto";
import dotenv from "dotenv";
import * as fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureServerPdfSchema, ensureSearchTrgmIndexes } from "./serverPdfSchema.js";
import { getConfiguredAppEdition } from "./appEdition.js";
import { migrateAccountEditions } from "./accountEditionMigration.js";

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/** SQLite 文件与 db.js 同目录下的 data/，不依赖进程 cwd */
const SQLITE_FILE = process.env.SQLITE_FILE || path.join(__dirname, "data", "app.sqlite");

// 尝试加载 sqlite3，如果失败则使用 sql.js
try {
  var sqlite3 = await import("sqlite3");
  var { open } = await import("sqlite");
} catch (e) {
  console.log("[db] sqlite3 not available, using sql.js fallback");
}

const { Pool } = pg;

// ==================== 配置 ====================
const USE_POSTGRES = process.env.USE_POSTGRES === "true" || !!process.env.DATABASE_URL;
const POSTGRES_URL = process.env.POSTGRES_URL || process.env.DATABASE_URL;
export const INITIAL_POINT_GRANT_UNITS = 17_000;

export function initialPointGrantUnits(edition = getConfiguredAppEdition()) {
  return edition === "school" ? INITIAL_POINT_GRANT_UNITS : 0;
}

// ==================== PostgreSQL 连接池 ====================
let pgPool = null;
if (POSTGRES_URL) {
  try {
    pgPool = new Pool({ connectionString: POSTGRES_URL });
    pgPool.on("error", (err) => {
      console.error("[db] PostgreSQL pool error:", err.message);
    });
    console.log("[db] PostgreSQL enabled:", POSTGRES_URL.replace(/\/\/.*@/, "//***@"));
  } catch (e) {
    console.error("[db] Failed to create PostgreSQL pool:", e.message);
    pgPool = null;
  }
} else {
  console.log("[db] PostgreSQL not enabled (POSTGRES_URL/DATABASE_URL not set)");
}

export function isPostgres() {
  return !!pgPool;
}

export { pgPool };

// ==================== SQLite 连接（降级）====================
let sqliteDbPromise = null;
let sqliteAccessTail = Promise.resolve();
let sqlJsLockFd;

function acquireSqlJsProcessLock() {
  const lockFile = `${SQLITE_FILE}.sqljs.lock`;
  fs.mkdirSync(path.dirname(SQLITE_FILE), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      sqlJsLockFd = fs.openSync(lockFile, "wx", 0o600);
      fs.writeFileSync(sqlJsLockFd, String(process.pid));
      const release = () => {
        if (sqlJsLockFd === undefined) return;
        try {
          fs.closeSync(sqlJsLockFd);
        } catch {
          // Best-effort cleanup during process shutdown.
        }
        sqlJsLockFd = undefined;
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {
          // Best-effort cleanup during process shutdown.
        }
      };
      process.once("exit", release);
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let ownerPid;
      try {
        ownerPid = Number(fs.readFileSync(lockFile, "utf8"));
        if (Number.isSafeInteger(ownerPid) && ownerPid > 0) process.kill(ownerPid, 0);
      } catch (ownerError) {
        if (ownerError?.code === "ESRCH") {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
        if (ownerError?.code && ownerError.code !== "EPERM") throw ownerError;
      }
      throw new Error(
        `sql.js database is already open by process ${ownerPid || "unknown"}; use PostgreSQL or native SQLite for multiple server processes`,
      );
    }
  }
  throw new Error("Unable to acquire sql.js database process lock");
}

/** Serialize access to the single SQLite connection, including reads. */
async function withSqliteAccess(task) {
  const previous = sqliteAccessTail;
  let release;
  sqliteAccessTail = new Promise((resolve) => {
    release = resolve;
  });
  await previous.catch(() => undefined);
  try {
    return await task();
  } finally {
    release();
  }
}

function makeSqliteFacade(raw, transaction) {
  return {
    dialect: "sqlite",
    run: (sql, params = []) => withSqliteAccess(() => raw.run(sql, params)),
    get: (sql, params = []) => withSqliteAccess(() => raw.get(sql, params)),
    all: (sql, params = []) => withSqliteAccess(() => raw.all(sql, params)),
    exec: (sql) => withSqliteAccess(() => raw.exec(sql)),
    _transaction: (callback, options) => withSqliteAccess(() => transaction(callback, options)),
  };
}

export async function getSqliteDb() {
  if (!sqliteDbPromise) {
    sqliteDbPromise = (async () => {
      if (typeof open === "function" && sqlite3) {
        const db = await open({
          filename: SQLITE_FILE,
          driver: sqlite3.Database,
        });
        await db.exec("PRAGMA foreign_keys = ON");
        const raw = {
          run: (sql, params = []) => db.run(sql, params),
          get: (sql, params = []) => db.get(sql, params),
          all: (sql, params = []) => db.all(sql, params),
          exec: (sql) => db.exec(sql),
        };
        return makeSqliteFacade(raw, async (callback, { foreignKeysOff = false } = {}) => {
          if (foreignKeysOff) await raw.exec("PRAGMA foreign_keys = OFF");
          await raw.exec("BEGIN IMMEDIATE");
          const tx = { dialect: "sqlite", ...raw };
          try {
            const result = await callback(tx);
            await raw.exec("COMMIT");
            return result;
          } catch (error) {
            try {
              await raw.exec("ROLLBACK");
            } catch {
              // Preserve the transaction error.
            }
            throw error;
          } finally {
            await raw.exec("PRAGMA foreign_keys = ON");
          }
        });
      }

      // sql.js is an in-memory SQLite engine. Successful mutations are
      // atomically exported; transactions export exactly once after commit.
      acquireSqlJsProcessLock();
      const initSqlJs = await import("sql.js");
      const SQL = await initSqlJs.default();
      let db;
      const enableSqlJsForeignKeys = () => db.run("PRAGMA foreign_keys = ON");
      try {
        const data = fs.readFileSync(SQLITE_FILE);
        db = new SQL.Database(data);
      } catch (e) {
        if (e?.code === "ENOENT") {
          db = new SQL.Database();
        } else {
          throw new Error(
            `Refusing to replace unreadable SQLite database ${SQLITE_FILE}: ${e?.message || e}`,
          );
        }
      }
      enableSqlJsForeignKeys();

      const persistSqlJsDb = () => {
        fs.mkdirSync(path.dirname(SQLITE_FILE), { recursive: true });
        const tempFile = `${SQLITE_FILE}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
        let fd;
        try {
          fd = fs.openSync(tempFile, "wx", 0o600);
          fs.writeFileSync(fd, Buffer.from(db.export()));
          fs.fsyncSync(fd);
          fs.closeSync(fd);
          fd = undefined;
          fs.renameSync(tempFile, SQLITE_FILE);
        } catch (error) {
          if (fd !== undefined) {
            try {
              fs.closeSync(fd);
            } catch {
              // Preserve the original persistence error.
            }
          }
          try {
            fs.rmSync(tempFile, { force: true });
          } catch {
            // Preserve the original persistence error.
          }
          throw error;
        } finally {
          // sql.js export resets connection pragmas. Keep constraints active
          // after every persisted write, including the edition foreign key.
          enableSqlJsForeignKeys();
        }
      };

      const raw = {
        run: async (sql, params = []) => {
          db.run(sql, params);
          const lastIdResult = db.exec("SELECT last_insert_rowid() AS id");
          return {
            lastID: lastIdResult?.[0]?.values?.[0]?.[0],
            changes: db.getRowsModified(),
          };
        },
        get: async (sql, params = []) => {
          const stmt = db.prepare(sql);
          try {
            stmt.bind(params);
            return stmt.step() ? stmt.getAsObject() : null;
          } finally {
            stmt.free();
          }
        },
        all: async (sql, params = []) => {
          const stmt = db.prepare(sql);
          try {
            stmt.bind(params);
            const results = [];
            while (stmt.step()) results.push(stmt.getAsObject());
            return results;
          } finally {
            stmt.free();
          }
        },
        exec: async (sql) => {
          db.run(sql);
        },
      };

      const facade = makeSqliteFacade(
        {
          ...raw,
          run: async (sql, params = []) => {
            const result = await raw.run(sql, params);
            persistSqlJsDb();
            return result;
          },
          exec: async (sql) => {
            await raw.exec(sql);
            persistSqlJsDb();
          },
        },
        async (callback, { foreignKeysOff = false } = {}) => {
          const snapshot = db.export();
          try {
            await raw.exec(`PRAGMA foreign_keys = ${foreignKeysOff ? "OFF" : "ON"}`);
            await raw.exec("BEGIN IMMEDIATE");
            const result = await callback({ dialect: "sqlite", ...raw });
            await raw.exec("COMMIT");
            persistSqlJsDb();
            return result;
          } catch (error) {
            try {
              db.close();
            } catch {
              // Continue restoring the pre-transaction snapshot.
            }
            db = new SQL.Database(snapshot);
            enableSqlJsForeignKeys();
            throw error;
          } finally {
            enableSqlJsForeignKeys();
          }
        },
      );
      return facade;
    })();
  }
  return sqliteDbPromise;
}

/**
 * Run work atomically against the active application database.
 * PostgreSQL failures are propagated and never trigger a mid-request fallback.
 */
export async function withDatabaseTransaction(callback) {
  if (pgPool) {
    const client = await pgPool.connect();
    try {
      await client.query("BEGIN");
      const tx = {
        dialect: "postgres",
        query: (sql, params = []) => client.query(sql, params),
        run: async (sql, params = []) => {
          const result = await client.query(sql, params);
          return { changes: result.rowCount, rows: result.rows };
        },
        get: async (sql, params = []) => {
          const result = await client.query(sql, params);
          return result.rows[0] || null;
        },
        all: async (sql, params = []) => {
          const result = await client.query(sql, params);
          return result.rows;
        },
      };
      const result = await callback(tx);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Preserve the original transaction error.
      }
      throw error;
    } finally {
      client.release();
    }
  }

  const db = await getSqliteDb();
  return db._transaction(callback);
}

// ==================== 初始化 ====================
export async function initDatabase() {
  if (pgPool) {
    let postgresReachable = false;
    let billingClient = null;
    try {
      await pgPool.query("SELECT 1");
      postgresReachable = true;
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS search_histories (
          id SERIAL PRIMARY KEY,
          query TEXT NOT NULL,
          source TEXT,
          result_count INTEGER DEFAULT 0,
          created_at TIMESTAMP DEFAULT NOW()
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL UNIQUE,
          password_hash TEXT NOT NULL,
          email TEXT UNIQUE,
          phone TEXT UNIQUE,
          created_at BIGINT NOT NULL
        )
      `);
      // Older Material KB deployments used a timestamp-based users table and
      // did not have a phone column. CREATE TABLE IF NOT EXISTS does not
      // migrate an existing table, so normalize that legacy schema before any
      // authentication queries or registrations run.
      await pgPool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS phone TEXT`);
      await pgPool.query(`
        DO $$
        DECLARE created_at_type TEXT;
        BEGIN
          SELECT data_type INTO created_at_type
          FROM information_schema.columns
          WHERE table_schema = current_schema()
            AND table_name = 'users'
            AND column_name = 'created_at';

          IF created_at_type LIKE 'timestamp%' THEN
            ALTER TABLE users
              ALTER COLUMN created_at TYPE BIGINT
              USING CASE
                WHEN created_at IS NULL THEN (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT
                ELSE (EXTRACT(EPOCH FROM created_at) * 1000)::BIGINT
              END;
          ELSIF created_at_type IN ('integer', 'smallint') THEN
            ALTER TABLE users
              ALTER COLUMN created_at TYPE BIGINT
              USING created_at::BIGINT;
          END IF;
        END $$
      `);
      await pgPool.query(`UPDATE users SET created_at = $1 WHERE created_at IS NULL`, [Date.now()]);
      await pgPool.query(`ALTER TABLE users ALTER COLUMN created_at SET NOT NULL`);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_wechat_identities (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
          openid TEXT NOT NULL UNIQUE,
          unionid TEXT,
          nickname TEXT,
          avatar_url TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        )
      `);
      await withDatabaseTransaction(migrateAccountEditions);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_skill (
          user_id TEXT PRIMARY KEY,
          persona_id TEXT DEFAULT 'researcher',
          favorite_keywords TEXT,
          downloaded_papers TEXT,
          answer_feedback TEXT,
          updated_at BIGINT NOT NULL
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_downloaded_paper (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          paper_id TEXT NOT NULL,
          paper_title TEXT,
          doi TEXT,
          download_source TEXT,
          ts BIGINT NOT NULL,
          UNIQUE(user_id, paper_id)
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_answer_feedback (
          id SERIAL PRIMARY KEY,
          user_id TEXT NOT NULL,
          query TEXT,
          answer TEXT,
          feedback_value INTEGER NOT NULL,
          ts BIGINT NOT NULL
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_student_verifications (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
          status TEXT NOT NULL CHECK (status IN ('verified', 'rejected')),
          confidence DOUBLE PRECISION,
          model TEXT,
          document_hash TEXT,
          details_json TEXT,
          verified_at BIGINT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        )
      `);
      await pgPool.query(`ALTER TABLE user_student_verifications ADD COLUMN IF NOT EXISTS document_hash TEXT`);
      await pgPool.query(`CREATE UNIQUE INDEX IF NOT EXISTS user_student_verifications_document_hash_unique ON user_student_verifications(document_hash) WHERE document_hash IS NOT NULL`);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_chat_sessions (
          user_id TEXT PRIMARY KEY,
          sessions_json TEXT NOT NULL,
          updated_at BIGINT NOT NULL,
          revision BIGINT NOT NULL DEFAULT 0,
          schema_version INTEGER NOT NULL DEFAULT 1
        )
      `);
      await pgPool.query(`ALTER TABLE user_chat_sessions ADD COLUMN IF NOT EXISTS revision BIGINT DEFAULT 0`);
      await pgPool.query(`ALTER TABLE user_chat_sessions ADD COLUMN IF NOT EXISTS schema_version INTEGER DEFAULT 1`);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_chat_sessions_by_edition (
          user_id TEXT NOT NULL,
          edition TEXT NOT NULL CHECK (edition IN ('school', 'enterprise', 'finance')),
          sessions_json TEXT NOT NULL,
          updated_at BIGINT NOT NULL,
          revision BIGINT NOT NULL DEFAULT 0,
          schema_version INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (user_id, edition)
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS user_chat_session_items (
          user_id TEXT NOT NULL,
          edition TEXT NOT NULL CHECK (edition IN ('school', 'enterprise', 'finance')),
          session_id TEXT NOT NULL,
          session_json TEXT NOT NULL,
          updated_at BIGINT NOT NULL,
          PRIMARY KEY (user_id, edition, session_id)
        )
      `);
      await pgPool.query(`
        CREATE INDEX IF NOT EXISTS user_chat_session_items_updated_idx
        ON user_chat_session_items (user_id, edition, updated_at DESC)
      `);
      // Existing installations were created with a two-edition CHECK constraint.
      // Replace only CHECK constraints mentioning edition so finance sessions can
      // be stored without changing any user data.
      await pgPool.query(`
        DO $$
        DECLARE c RECORD;
        BEGIN
          FOR c IN
            SELECT conname, pg_get_constraintdef(oid) AS definition
            FROM pg_constraint
            WHERE conrelid = 'user_chat_sessions_by_edition'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) ILIKE '%edition%'
          LOOP
            IF c.definition NOT ILIKE '%finance%' THEN
              EXECUTE format('ALTER TABLE user_chat_sessions_by_edition DROP CONSTRAINT %I', c.conname);
            END IF;
          END LOOP;
          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint
            WHERE conrelid = 'user_chat_sessions_by_edition'::regclass
              AND contype = 'c'
              AND pg_get_constraintdef(oid) ILIKE '%finance%'
          ) THEN
            ALTER TABLE user_chat_sessions_by_edition
              ADD CONSTRAINT user_chat_sessions_by_edition_edition_check
              CHECK (edition IN ('school', 'enterprise', 'finance'));
          END IF;
        END $$;
      `);
      await pgPool.query(`
        INSERT INTO user_chat_sessions_by_edition
          (user_id, edition, sessions_json, updated_at, revision, schema_version)
        SELECT user_id, 'school', sessions_json, updated_at, revision, schema_version
        FROM user_chat_sessions
        ON CONFLICT (user_id, edition) DO NOTHING
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS query_log (
          id BIGSERIAL PRIMARY KEY,
          user_id TEXT,
          query TEXT,
          filters TEXT,
          result_count INTEGER DEFAULT 0,
          latency_ms INTEGER DEFAULT 0,
          ts BIGINT NOT NULL
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS feedback (
          id BIGSERIAL PRIMARY KEY,
          message_id TEXT NOT NULL,
          user_id TEXT,
          channel TEXT,
          value INTEGER NOT NULL,
          ts BIGINT NOT NULL
        )
      `);
      await pgPool.query(`
        CREATE TABLE IF NOT EXISTS client_logs (
          id BIGSERIAL PRIMARY KEY,
          level TEXT NOT NULL,
          message TEXT NOT NULL,
          stack TEXT,
          user_agent TEXT,
          url TEXT,
          timestamp TEXT,
          created_at BIGINT NOT NULL
        )
      `);
      await ensureServerPdfSchema(pgPool);
      await ensureSearchTrgmIndexes(pgPool);
      billingClient = await pgPool.connect();
      await billingClient.query("BEGIN");
      await billingClient.query(`
        CREATE TABLE IF NOT EXISTS finance_subscriptions (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
          expires_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        )
      `);
      await billingClient.query(`
        CREATE TABLE IF NOT EXISTS point_wallets (
          user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
          balance_units BIGINT NOT NULL,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL
        )
      `);
      await billingClient.query(`
        CREATE TABLE IF NOT EXISTS point_operations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          operation_type TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          request_hash TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
          cost_units BIGINT,
          billing_details_json TEXT,
          result_json TEXT,
          receipt_json TEXT,
          error_code TEXT,
          lease_expires_at BIGINT,
          lease_token TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL,
          completed_at BIGINT,
          UNIQUE(user_id, operation_type, idempotency_key)
        )
      `);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS lease_token TEXT`);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS qa_version INTEGER`);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS qa_question TEXT`);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS qa_answer_preview TEXT`);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS qa_deep_answer_preview TEXT`);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS qa_paused INTEGER`);
      await billingClient.query(`ALTER TABLE point_operations ADD COLUMN IF NOT EXISTS qa_edition TEXT`);
      await billingClient.query(`
        CREATE UNIQUE INDEX IF NOT EXISTS point_operations_one_processing_per_user
        ON point_operations(user_id) WHERE status = 'processing'
      `);
      await billingClient.query(`
        CREATE INDEX IF NOT EXISTS point_operations_admin_qa_completed
        ON point_operations(completed_at DESC, id DESC)
        WHERE operation_type = 'search' AND status = 'completed' AND qa_version = 1
      `);
      await billingClient.query(`
        CREATE INDEX IF NOT EXISTS query_log_ts_idx
        ON query_log(ts)
      `);
      await billingClient.query(`
        CREATE TABLE IF NOT EXISTS point_ledger (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          operation_id TEXT REFERENCES point_operations(id) ON DELETE RESTRICT,
          entry_type TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          delta_units BIGINT NOT NULL,
          balance_after_units BIGINT NOT NULL,
          metadata_json TEXT,
          created_at BIGINT NOT NULL,
          UNIQUE(user_id, idempotency_key)
        )
      `);
      await billingClient.query(`
        CREATE INDEX IF NOT EXISTS point_ledger_operation_id
        ON point_ledger(operation_id)
      `);
      await billingClient.query(`
        CREATE INDEX IF NOT EXISTS point_operations_type_status_completed
        ON point_operations(operation_type, status, completed_at DESC)
      `);
      await billingClient.query(`
        CREATE TABLE IF NOT EXISTS point_recharge_orders (
          id TEXT PRIMARY KEY,
          order_no TEXT NOT NULL UNIQUE,
          user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
          package_id TEXT NOT NULL,
          description TEXT,
          provider TEXT NOT NULL CHECK (provider IN ('alipay', 'wechat')),
          idempotency_key TEXT NOT NULL,
          amount_fen BIGINT NOT NULL CHECK (amount_fen > 0),
          point_units BIGINT NOT NULL CHECK (point_units > 0),
          balance_before_units BIGINT,
          balance_after_units BIGINT,
          status TEXT NOT NULL CHECK (status IN ('creating', 'pending', 'paid', 'failed', 'closed')),
          code_url TEXT,
          provider_order_id TEXT,
          provider_transaction_id TEXT,
          failure_code TEXT,
          created_at BIGINT NOT NULL,
          updated_at BIGINT NOT NULL,
          expires_at BIGINT NOT NULL,
          paid_at BIGINT,
          UNIQUE(user_id, idempotency_key),
          UNIQUE(provider, provider_transaction_id)
        )
      `);
      await billingClient.query(`ALTER TABLE point_recharge_orders ADD COLUMN IF NOT EXISTS description TEXT`);
      await billingClient.query(`ALTER TABLE point_recharge_orders ADD COLUMN IF NOT EXISTS balance_before_units BIGINT`);
      await billingClient.query(`ALTER TABLE point_recharge_orders ADD COLUMN IF NOT EXISTS balance_after_units BIGINT`);
      await billingClient.query(`
        CREATE INDEX IF NOT EXISTS point_recharge_orders_user_created
        ON point_recharge_orders(user_id, created_at DESC)
      `);
      await billingClient.query(`
        CREATE OR REPLACE FUNCTION reject_point_ledger_mutation() RETURNS trigger AS $$
        BEGIN
          IF TG_OP = 'DELETE'
             AND current_setting('quantum_pinnacle.allow_user_purge', true) = 'on' THEN
            RETURN OLD;
          END IF;
          RAISE EXCEPTION 'point_ledger is immutable';
        END;
        $$ LANGUAGE plpgsql
      `);
      await billingClient.query(`
        DROP TRIGGER IF EXISTS point_ledger_immutable ON point_ledger;
        CREATE TRIGGER point_ledger_immutable
        BEFORE UPDATE OR DELETE ON point_ledger
        FOR EACH ROW EXECUTE FUNCTION reject_point_ledger_mutation()
      `);
      await billingClient.query(`
        CREATE OR REPLACE FUNCTION reject_point_ledger_truncate() RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'point_ledger is immutable';
        END;
        $$ LANGUAGE plpgsql
      `);
      await billingClient.query(`
        DROP TRIGGER IF EXISTS point_ledger_no_truncate ON point_ledger;
        CREATE TRIGGER point_ledger_no_truncate
        BEFORE TRUNCATE ON point_ledger
        FOR EACH STATEMENT EXECUTE FUNCTION reject_point_ledger_truncate()
      `);
      await billingClient.query("COMMIT");
      billingClient.release();
      billingClient = null;
      await withDatabaseTransaction(async tx => { await tx.run(`CREATE TABLE IF NOT EXISTS user_chat_session_deletions (user_id TEXT NOT NULL, edition TEXT NOT NULL, session_id TEXT NOT NULL, deleted_at BIGINT NOT NULL, PRIMARY KEY(user_id,edition,session_id))`); });
      await migrateLegacyChatSessionItems();
      await backfillPointWallets();
      await backfillAdminQaMetadata();
      // 若文献表存在则补齐按年份倒排索引，避免管理端文献列表每次全表排序
      try {
        const hasAizhishi = await pgPool.query("SELECT to_regclass('public.aizhishi_papers') AS tbl");
        if (hasAizhishi.rows[0]?.tbl) {
          await pgPool.query("CREATE INDEX IF NOT EXISTS idx_aizhishi_papers_year_desc ON aizhishi_papers (year DESC NULLS LAST)");
        }
      } catch (idxErr) {
        console.warn("[db] optional aizhishi_papers year index skipped:", idxErr?.message || idxErr);
      }
      databaseReady = true;
      console.log("[db] PostgreSQL tables initialized");
      return;
    } catch (e) {
      if (billingClient) {
        try {
          await billingClient.query("ROLLBACK");
        } catch {
          // Preserve the initialization error.
        }
        billingClient.release();
      }
      console.error("[db] PostgreSQL init error:", e.message);
      if (postgresReachable) {
        databaseReady = false;
        throw e;
      }
      if (!postgresReachable && (process.env.POSTGRES_URL || process.env.DATABASE_URL) && String(process.env.NODE_ENV ?? "").toLowerCase() === "production") {
        throw new Error(`[db] 生产环境 PostgreSQL 不可达，拒绝降级到 SQLite。请检查 DATABASE_URL 和 PostgreSQL 服务状态。原始错误: ${e.message}`);
      }
      if (pgPool) {
        try {
          await pgPool.end();
        } catch (_) {
          /* ignore */
        }
        pgPool = null;
      }
      console.warn("[db] PostgreSQL 不可连接，降级为 SQLite（请检查服务是否启动、DATABASE_URL 是否正确）");
    }
  }

  // SQLite 降级初始化
  try {
    const db = await getSqliteDb();
    await db.exec(`
      CREATE TABLE IF NOT EXISTS search_histories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        query TEXT NOT NULL,
        source TEXT,
        result_count INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        email TEXT UNIQUE,
        phone TEXT UNIQUE,
        created_at INTEGER NOT NULL
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_wechat_identities (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
        openid TEXT NOT NULL UNIQUE,
        unionid TEXT UNIQUE,
        nickname TEXT,
        avatar_url TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    await db._transaction(migrateAccountEditions, { foreignKeysOff: true });
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_skill (
        user_id TEXT PRIMARY KEY,
        persona_id TEXT DEFAULT 'researcher',
        favorite_keywords TEXT,
        downloaded_papers TEXT,
        answer_feedback TEXT,
        updated_at INTEGER NOT NULL
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_downloaded_paper (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        paper_id TEXT NOT NULL,
        paper_title TEXT,
        doi TEXT,
        download_source TEXT,
        ts INTEGER NOT NULL,
        UNIQUE(user_id, paper_id)
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_answer_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        query TEXT,
        answer TEXT,
        feedback_value INTEGER NOT NULL,
        ts INTEGER NOT NULL
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_student_verifications (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
        status TEXT NOT NULL CHECK (status IN ('verified', 'rejected')),
        confidence REAL,
        model TEXT,
        document_hash TEXT,
        details_json TEXT,
        verified_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    try {
      await db.exec(`ALTER TABLE user_student_verifications ADD COLUMN document_hash TEXT`);
    } catch (_) { /* column already exists */ }
    await db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS user_student_verifications_document_hash_unique ON user_student_verifications(document_hash) WHERE document_hash IS NOT NULL`);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_chat_sessions (
        user_id TEXT PRIMARY KEY,
        sessions_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 1
      )
    `);
    try {
      await db.exec(`ALTER TABLE user_chat_sessions ADD COLUMN revision INTEGER DEFAULT 0`);
    } catch (_) { /* column already exists */ }
    try {
      await db.exec(`ALTER TABLE user_chat_sessions ADD COLUMN schema_version INTEGER DEFAULT 1`);
    } catch (_) { /* column already exists */ }
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_chat_sessions_by_edition (
        user_id TEXT NOT NULL,
        edition TEXT NOT NULL CHECK (edition IN ('school', 'enterprise', 'finance')),
        sessions_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        revision INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (user_id, edition)
      )
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS user_chat_session_items (
        user_id TEXT NOT NULL,
        edition TEXT NOT NULL CHECK (edition IN ('school', 'enterprise', 'finance')),
        session_id TEXT NOT NULL,
        session_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, edition, session_id)
      )
    `);
    await db.exec(`
      CREATE INDEX IF NOT EXISTS user_chat_session_items_updated_idx
      ON user_chat_session_items (user_id, edition, updated_at DESC)
    `);
    const editionTable = await db.get(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
      ["user_chat_sessions_by_edition"],
    );
    if (editionTable?.sql && !String(editionTable.sql).toLowerCase().includes("'finance'")) {
      await db._transaction(async (tx) => {
        await tx.exec(`
          CREATE TABLE user_chat_sessions_by_edition__finance (
            user_id TEXT NOT NULL,
            edition TEXT NOT NULL CHECK (edition IN ('school', 'enterprise', 'finance')),
            sessions_json TEXT NOT NULL,
            updated_at INTEGER NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            schema_version INTEGER NOT NULL DEFAULT 1,
            PRIMARY KEY (user_id, edition)
          )
        `);
        await tx.exec(`INSERT INTO user_chat_sessions_by_edition__finance
          (user_id, edition, sessions_json, updated_at, revision, schema_version)
          SELECT user_id, edition, sessions_json, updated_at, revision, schema_version
          FROM user_chat_sessions_by_edition`);
        await tx.exec("DROP TABLE user_chat_sessions_by_edition");
        await tx.exec("ALTER TABLE user_chat_sessions_by_edition__finance RENAME TO user_chat_sessions_by_edition");
      });
    }
    await db.exec(`
      INSERT OR IGNORE INTO user_chat_sessions_by_edition
        (user_id, edition, sessions_json, updated_at, revision, schema_version)
      SELECT user_id, 'school', sessions_json, updated_at, revision, schema_version
      FROM user_chat_sessions
    `);
    await db.exec(`
      CREATE TABLE IF NOT EXISTS finance_subscriptions (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS point_wallets (
        user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
        balance_units INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS point_operations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        operation_type TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
        cost_units INTEGER,
        billing_details_json TEXT,
        result_json TEXT,
        receipt_json TEXT,
        error_code TEXT,
        lease_expires_at INTEGER,
        lease_token TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        UNIQUE(user_id, operation_type, idempotency_key)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS point_operations_one_processing_per_user
      ON point_operations(user_id) WHERE status = 'processing';
      CREATE TABLE IF NOT EXISTS point_ledger (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        operation_id TEXT REFERENCES point_operations(id) ON DELETE RESTRICT,
        entry_type TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        delta_units INTEGER NOT NULL,
        balance_after_units INTEGER NOT NULL,
        metadata_json TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(user_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS point_ledger_operation_id
      ON point_ledger(operation_id);
      CREATE INDEX IF NOT EXISTS point_operations_type_status_completed
      ON point_operations(operation_type, status, completed_at DESC);
      CREATE TABLE IF NOT EXISTS point_recharge_orders (
        id TEXT PRIMARY KEY,
        order_no TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        package_id TEXT NOT NULL,
        description TEXT,
        provider TEXT NOT NULL CHECK (provider IN ('alipay', 'wechat')),
        idempotency_key TEXT NOT NULL,
        amount_fen INTEGER NOT NULL CHECK (amount_fen > 0),
        point_units INTEGER NOT NULL CHECK (point_units > 0),
        balance_before_units INTEGER,
        balance_after_units INTEGER,
        status TEXT NOT NULL CHECK (status IN ('creating', 'pending', 'paid', 'failed', 'closed')),
        code_url TEXT,
        provider_order_id TEXT,
        provider_transaction_id TEXT,
        failure_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        paid_at INTEGER,
        UNIQUE(user_id, idempotency_key),
        UNIQUE(provider, provider_transaction_id)
      );
      CREATE INDEX IF NOT EXISTS point_recharge_orders_user_created
      ON point_recharge_orders(user_id, created_at DESC);
      CREATE TRIGGER IF NOT EXISTS point_ledger_no_update
      BEFORE UPDATE ON point_ledger
      BEGIN SELECT RAISE(ABORT, 'point_ledger is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS point_ledger_no_delete
      BEFORE DELETE ON point_ledger
      BEGIN SELECT RAISE(ABORT, 'point_ledger is immutable'); END
    `);
    try {
      await db.exec(`ALTER TABLE point_operations ADD COLUMN lease_token TEXT`);
    } catch (_) {
      /* Existing database already has the lease fencing column. */
    }
    for (const columnSql of [
      "qa_version INTEGER",
      "qa_question TEXT",
      "qa_answer_preview TEXT",
      "qa_deep_answer_preview TEXT",
      "qa_paused INTEGER",
      "qa_edition TEXT",
    ]) {
      try {
        await db.exec(`ALTER TABLE point_operations ADD COLUMN ${columnSql}`);
      } catch (_) {
        /* Existing database already has the admin QA summary column. */
      }
    }
    await db.exec(`
      CREATE INDEX IF NOT EXISTS point_operations_admin_qa_completed
      ON point_operations(completed_at DESC, id DESC)
      WHERE operation_type = 'search' AND status = 'completed' AND qa_version = 1;
    `);
    try {
      await db.exec(`ALTER TABLE point_recharge_orders ADD COLUMN description TEXT`);
    } catch (_) {
      /* Existing database already has the payment description column. */
    }
    for (const column of ["balance_before_units", "balance_after_units"]) {
      try {
        await db.exec(`ALTER TABLE point_recharge_orders ADD COLUMN ${column} INTEGER`);
      } catch (_) {
        /* Existing database already has this recharge balance column. */
      }
    }
    // papers 表（本地文献库）
    await db.exec(`
      CREATE TABLE IF NOT EXISTS papers (
        paper_id TEXT PRIMARY KEY,
        doi TEXT,
        title TEXT NOT NULL,
        abstract TEXT,
        year INTEGER,
        venue TEXT,
        oa_status TEXT,
        source_batch TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        arxiv_id TEXT,
        authors_json TEXT,
        abs_url TEXT,
        pdf_url TEXT,
        patent_number TEXT
      )
    `);
    // 兼容升级：旧表缺少 patent_number 列时自动添加
    try {
      await db.exec(`ALTER TABLE papers ADD COLUMN patent_number TEXT`);
    } catch (_) {
      /* 列已存在则忽略 */
    }
    // query_log 表
    await db.exec(`
      CREATE TABLE IF NOT EXISTS query_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        query TEXT,
        filters TEXT,
        result_count INTEGER DEFAULT 0,
        latency_ms INTEGER DEFAULT 0,
        ts INTEGER NOT NULL
      )
    `);
    // feedback 表
    await db.exec(`
      CREATE TABLE IF NOT EXISTS feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        message_id TEXT NOT NULL,
        user_id TEXT,
        channel TEXT,
        value INTEGER NOT NULL,
        ts INTEGER NOT NULL
      )
    `);
    // pdf_download_log 表
    await db.exec(`
      CREATE TABLE IF NOT EXISTS pdf_download_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT,
        paper_id TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS client_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        message TEXT NOT NULL,
        stack TEXT,
        user_agent TEXT,
        url TEXT,
        timestamp TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS query_log_ts_idx ON query_log(ts);
    `);
    console.log("[db] SQLite tables initialized");
  } catch (e) {
    console.error("[db] SQLite init error:", e.message);
    databaseReady = false;
    throw e;
  }

  await withDatabaseTransaction(async tx => { await tx.run(`CREATE TABLE IF NOT EXISTS user_chat_session_deletions (user_id TEXT NOT NULL, edition TEXT NOT NULL, session_id TEXT NOT NULL, deleted_at BIGINT NOT NULL, PRIMARY KEY(user_id,edition,session_id))`); });
      await migrateLegacyChatSessionItems();
  await backfillPointWallets();
  await backfillAdminQaMetadata();
  databaseReady = true;
}

/** 从 search 结果与计费明细提取管理端 AI 问答摘要列（避免列表查询扫描超大 result_json TOAST）。 */
export function extractAdminQaSummary(result, billingDetails) {
  let parsedResult = result;
  if (typeof parsedResult === "string") {
    try { parsedResult = JSON.parse(parsedResult); } catch { parsedResult = null; }
  }
  let parsedDetails = billingDetails;
  if (typeof parsedDetails === "string") {
    try { parsedDetails = JSON.parse(parsedDetails); } catch { parsedDetails = null; }
  }
  const version = Number(parsedResult?.adminQa?.version);
  if (version !== 1) {
    return {
      qaVersion: 0,
      qaQuestion: null,
      qaAnswerPreview: null,
      qaDeepAnswerPreview: null,
      qaPaused: 0,
      qaEdition: null,
    };
  }
  const rawEdition = String(parsedDetails?.edition ?? "").trim().toLowerCase();
  return {
    qaVersion: 1,
    qaQuestion: String(parsedResult?.adminQa?.question ?? "").slice(0, 500),
    qaAnswerPreview: String(parsedResult?.synthesis ?? "").slice(0, 500),
    qaDeepAnswerPreview: String(parsedResult?.deepSynthesis ?? "").slice(0, 500),
    qaPaused: parsedResult?.paused === true ? 1 : 0,
    qaEdition: rawEdition || null,
  };
}

let adminQaBackfillRunning = null;
/** 将尚未回填摘要列的已完成 search 操作分批写入 qa_* 列（幂等、仅跑一次）。 */
export async function backfillAdminQaMetadata({ batchSize = 50 } = {}) {
  if (adminQaBackfillRunning) return adminQaBackfillRunning;
  const task = (async () => {
    const size = Math.max(10, Math.min(200, Number(batchSize) || 50));
    let totalUpdated = 0;
    while (true) {
      let rows;
      if (pgPool) {
        const res = await pgPool.query(
          `SELECT id, result_json, billing_details_json
           FROM point_operations
           WHERE operation_type = 'search' AND status = 'completed'
             AND qa_version IS NULL AND result_json IS NOT NULL
           ORDER BY completed_at DESC NULLS LAST, id DESC
           LIMIT $1`,
          [size],
        );
        rows = res.rows;
      } else {
        const db = await getSqliteDb();
        rows = await db.all(
          `SELECT id, result_json, billing_details_json
           FROM point_operations
           WHERE operation_type = 'search' AND status = 'completed'
             AND qa_version IS NULL AND result_json IS NOT NULL
           ORDER BY completed_at DESC, id DESC
           LIMIT ?`,
          [size],
        );
      }
      if (!rows.length) break;
      await withDatabaseTransaction(async (tx) => {
        for (const row of rows) {
          const qa = extractAdminQaSummary(row.result_json, row.billing_details_json);
          if (tx.dialect === "postgres") {
            await tx.run(
              `UPDATE point_operations
               SET qa_version = $1, qa_question = $2, qa_answer_preview = $3,
                   qa_deep_answer_preview = $4, qa_paused = $5, qa_edition = $6
               WHERE id = $7`,
              [qa.qaVersion, qa.qaQuestion, qa.qaAnswerPreview, qa.qaDeepAnswerPreview, qa.qaPaused, qa.qaEdition, row.id],
            );
          } else {
            await tx.run(
              `UPDATE point_operations
               SET qa_version = ?, qa_question = ?, qa_answer_preview = ?,
                   qa_deep_answer_preview = ?, qa_paused = ?, qa_edition = ?
               WHERE id = ?`,
              [qa.qaVersion, qa.qaQuestion, qa.qaAnswerPreview, qa.qaDeepAnswerPreview, qa.qaPaused, qa.qaEdition, row.id],
            );
          }
        }
      });
      totalUpdated += rows.length;
      if (rows.length < size) break;
    }
    if (totalUpdated > 0) {
      console.log(`[db] 已回填 ${totalUpdated} 条 AI 问答摘要索引`);
    }
    return totalUpdated;
  })().finally(() => {
    adminQaBackfillRunning = null;
  });
  adminQaBackfillRunning = task;
  return task;
}

// ==================== 搜索历史 ====================
export async function saveSearchHistory(query, source, resultCount) {
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO search_histories (query, source, result_count, created_at) VALUES ($1,$2,$3,NOW())`,
      [query, source || null, resultCount || 0]
    );
  } else {
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO search_histories (query, source, result_count) VALUES (?,?,?)`,
      [query, source || null, resultCount || 0]
    );
  }
}

export async function getSearchHistory(limit = 50) {
  if (pgPool) {
    const r = await pgPool.query(
      `SELECT id, query, source, result_count, created_at FROM search_histories ORDER BY created_at DESC LIMIT $1`,
      [limit]
    );
    return r.rows;
  } else {
    const db = await getSqliteDb();
    return await db.all(
      `SELECT id, query, source, result_count, created_at FROM search_histories ORDER BY created_at DESC LIMIT ?`,
      [limit]
    );
  }
}

// ==================== 用户认证 ====================
export async function createUserRecord(id, username, passwordHash, email = null, phone = null) {
  const ts = Date.now();
  const edition = getConfiguredAppEdition();
  const grantUnits = initialPointGrantUnits(edition);
  return withDatabaseTransaction(async (tx) => {
    if (tx.dialect === "postgres") {
      await tx.run(
        `INSERT INTO users (id, username, password_hash, email, phone, created_at, edition) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [id, username, passwordHash, email, phone, ts, edition],
      );
      await tx.run(
        `INSERT INTO point_wallets (user_id, balance_units, created_at, updated_at) VALUES ($1,$2,$3,$3)`,
        [id, grantUnits, ts],
      );
      if (grantUnits > 0) {
        await tx.run(
          `INSERT INTO point_ledger
           (id, user_id, operation_id, entry_type, idempotency_key, delta_units, balance_after_units, metadata_json, created_at)
           VALUES ($1,$2,NULL,'signup_grant',$3,$4,$4,$5,$6)`,
          [crypto.randomUUID(), id, "signup_grant", grantUnits, JSON.stringify({ reason: "signup" }), ts],
        );
      }
    } else {
      await tx.run(
        `INSERT INTO users (id, username, password_hash, email, phone, created_at, edition) VALUES (?,?,?,?,?,?,?)`,
        [id, username, passwordHash, email, phone, ts, edition],
      );
      await tx.run(
        `INSERT INTO point_wallets (user_id, balance_units, created_at, updated_at) VALUES (?,?,?,?)`,
        [id, grantUnits, ts, ts],
      );
      if (grantUnits > 0) {
        await tx.run(
          `INSERT INTO point_ledger
           (id, user_id, operation_id, entry_type, idempotency_key, delta_units, balance_after_units, metadata_json, created_at)
           VALUES (?,?,NULL,'signup_grant',?,?,?,?,?)`,
          [crypto.randomUUID(), id, "signup_grant", grantUnits, grantUnits, JSON.stringify({ reason: "signup" }), ts],
        );
      }
    }
    return { id, username, balanceUnits: grantUnits };
  });
}

function parseStudentVerificationDetails(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "object") return value;
  try { return JSON.parse(value); } catch { return null; }
}

function publicStudentVerification(row) {
  if (!row) return { verified: false, status: null };
  return {
    verified: String(row.status) === "verified",
    status: String(row.status),
    confidence: row.confidence == null ? null : Number(row.confidence),
    model: row.model ? String(row.model) : null,
    details: parseStudentVerificationDetails(row.details_json),
    verifiedAt: row.verified_at == null ? null : Number(row.verified_at),
  };
}

export async function getStudentVerification(userId) {
  const id = String(userId ?? "").trim();
  if (!id) return { verified: false, status: null };
  if (pgPool) {
    const row = await pgPool.query(
      `SELECT status, confidence, model, details_json, verified_at
         FROM user_student_verifications WHERE user_id = $1`,
      [id],
    );
    return publicStudentVerification(row.rows[0]);
  }
  const db = await getSqliteDb();
  const row = await db.get(
    `SELECT status, confidence, model, details_json, verified_at
       FROM user_student_verifications WHERE user_id = ?`,
    [id],
  );
  return publicStudentVerification(row);
}

/** Mark a user verified and atomically grant the one-time 1,000 point bonus. */
export async function grantStudentVerification({ userId, confidence, model, documentHash, details = {} }) {
  const id = String(userId ?? "").trim();
  if (!id) throw new Error("userId is required");
  const confidenceValue = Number(confidence);
  const normalizedConfidence = Number.isFinite(confidenceValue) ? Math.max(0, Math.min(1, confidenceValue)) : null;
  const detailsJson = JSON.stringify(details ?? {});
  const normalizedDocumentHash = String(documentHash ?? "").trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedDocumentHash)) throw new Error("Valid documentHash is required");
  const ts = Date.now();
  const rewardUnits = 20_000;
  try {
    return await withDatabaseTransaction(async (tx) => {
      const wallet = tx.dialect === "postgres"
        ? await tx.get("SELECT balance_units FROM point_wallets WHERE user_id = $1 FOR UPDATE", [id])
        : await tx.get("SELECT balance_units FROM point_wallets WHERE user_id = ?", [id]);
      if (!wallet) throw new Error("Point wallet was not found");
      const existing = tx.dialect === "postgres"
        ? await tx.get("SELECT status, confidence, model, details_json, verified_at FROM user_student_verifications WHERE user_id = $1 FOR UPDATE", [id])
        : await tx.get("SELECT status, confidence, model, details_json, verified_at FROM user_student_verifications WHERE user_id = ?", [id]);
      if (existing?.status === "verified") {
        return { ...publicStudentVerification(existing), rewarded: false, balanceUnits: Number(wallet.balance_units) };
      }
      const reused = tx.dialect === "postgres"
        ? await tx.get("SELECT user_id FROM user_student_verifications WHERE document_hash = $1 FOR UPDATE", [normalizedDocumentHash])
        : await tx.get("SELECT user_id FROM user_student_verifications WHERE document_hash = ?", [normalizedDocumentHash]);
      if (reused && String(reused.user_id) !== id) {
        const error = new Error("该学生证图片已被其他账号用于认证");
        error.code = "student-card-already-used";
        error.status = 409;
        throw error;
      }
      const balanceUnits = Number(wallet.balance_units) + rewardUnits;
      if (!Number.isSafeInteger(balanceUnits)) throw new Error("Point balance exceeds safe integer range");
      if (tx.dialect === "postgres") {
        await tx.run(
          `INSERT INTO user_student_verifications (user_id,status,confidence,model,document_hash,details_json,verified_at,created_at,updated_at)
           VALUES ($1,'verified',$2,$3,$4,$5,$6,$6,$6)
           ON CONFLICT (user_id) DO UPDATE SET status='verified', confidence=EXCLUDED.confidence,
             model=EXCLUDED.model, document_hash=EXCLUDED.document_hash, details_json=EXCLUDED.details_json,
             verified_at=EXCLUDED.verified_at, updated_at=EXCLUDED.updated_at`,
          [id, normalizedConfidence, String(model ?? "").slice(0, 128) || null, normalizedDocumentHash, detailsJson, ts],
        );
        await tx.run("UPDATE point_wallets SET balance_units = $1, updated_at = $2 WHERE user_id = $3", [balanceUnits, ts, id]);
        await tx.run(
          `INSERT INTO point_ledger (id,user_id,operation_id,entry_type,idempotency_key,delta_units,balance_after_units,metadata_json,created_at)
           VALUES ($1,$2,NULL,'student_verification_grant',$3,$4,$5,$6,$7)
           ON CONFLICT (user_id,idempotency_key) DO NOTHING`,
          [crypto.randomUUID(), id, "student_verification_grant", rewardUnits, balanceUnits, detailsJson, ts],
        );
      } else {
        await tx.run(
          `INSERT INTO user_student_verifications (user_id,status,confidence,model,document_hash,details_json,verified_at,created_at,updated_at)
           VALUES (?,'verified',?,?,?,?,?,?,?)
           ON CONFLICT(user_id) DO UPDATE SET status='verified', confidence=excluded.confidence, model=excluded.model,
             document_hash=excluded.document_hash, details_json=excluded.details_json,
             verified_at=excluded.verified_at, updated_at=excluded.updated_at`,
          [id, normalizedConfidence, String(model ?? "").slice(0, 128) || null, normalizedDocumentHash, detailsJson, ts, ts, ts],
        );
        await tx.run("UPDATE point_wallets SET balance_units = ?, updated_at = ? WHERE user_id = ?", [balanceUnits, ts, id]);
        await tx.run(
          `INSERT OR IGNORE INTO point_ledger (id,user_id,operation_id,entry_type,idempotency_key,delta_units,balance_after_units,metadata_json,created_at)
           VALUES (?, ?, NULL, 'student_verification_grant', ?, ?, ?, ?, ?)`,
          [crypto.randomUUID(), id, "student_verification_grant", rewardUnits, balanceUnits, detailsJson, ts],
        );
      }
      return { verified: true, status: "verified", confidence: normalizedConfidence, model: String(model ?? "") || null,
        details, verifiedAt: ts, rewarded: true, balanceUnits };
    });
  } catch (error) {
    if (error?.code === "23505" && /document_hash/i.test(String(error?.constraint ?? error?.message))) {
      const conflict = new Error("该学生证图片已被其他账号用于认证");
      conflict.code = "student-card-already-used";
      conflict.status = 409;
      throw conflict;
    }
    throw error;
  }
}

export class WechatIdentityLinkError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "WechatIdentityLinkError";
    this.code = code;
  }
}

function normalizeWechatIdentity(identity) {
  const openid = String(identity?.openid ?? "").trim();
  const unionid = String(identity?.unionid ?? "").trim() || null;
  if (!openid || openid.length > 256 || (unionid && unionid.length > 256)) {
    throw new WechatIdentityLinkError("微信身份无效，请重新扫码", "wechat-identity-invalid");
  }
  return {
    openid,
    unionid,
    nickname: String(identity?.nickname ?? "微信用户").trim().slice(0, 128) || "微信用户",
    avatarUrl: String(identity?.avatarUrl ?? "").trim().slice(0, 2048) || null,
  };
}

export async function findUserByWechatIdentity(identity) {
  const normalized = normalizeWechatIdentity(identity);
  if (pgPool) {
    const result = await pgPool.query(
      `SELECT u.id, u.username, u.email, u.phone, u.created_at
         FROM user_wechat_identities w
         JOIN users u ON u.id = w.user_id
        WHERE u.edition = $3 AND w.edition = u.edition AND (w.openid = $1 OR ($2::text IS NOT NULL AND w.unionid = $2))
        LIMIT 1`,
      [normalized.openid, normalized.unionid, getConfiguredAppEdition()],
    );
    return result.rows[0] || null;
  }
  const db = await getSqliteDb();
  return await db.get(
    `SELECT u.id, u.username, u.email, u.phone, u.created_at
       FROM user_wechat_identities w
       JOIN users u ON u.id = w.user_id
      WHERE (w.openid = ? OR (? IS NOT NULL AND w.unionid = ?)) AND u.edition = ? AND w.edition = u.edition
      LIMIT 1`,
    [normalized.openid, normalized.unionid, normalized.unionid, getConfiguredAppEdition()],
  );
}

/**
 * Bind a verified WeChat identity to the account owning `phone`. If no such
 * account exists, create it and grant signup points in the same transaction.
 */
export async function bindWechatIdentityByVerifiedPhone({ identity, phone, newUser }) {
  const normalized = normalizeWechatIdentity(identity);
  const normalizedPhone = String(phone ?? "").trim();
  const ts = Date.now();
  return withDatabaseTransaction(async (tx) => {
    const linked = tx.dialect === "postgres"
      ? await tx.get(
        `SELECT u.id, u.username, u.email, u.phone
           FROM user_wechat_identities w
           JOIN users u ON u.id = w.user_id
          WHERE u.edition = $3 AND w.edition = u.edition AND (w.openid = $1 OR ($2::text IS NOT NULL AND w.unionid = $2))
          LIMIT 1 FOR UPDATE`,
        [normalized.openid, normalized.unionid, getConfiguredAppEdition()],
      )
      : await tx.get(
        `SELECT u.id, u.username, u.email, u.phone
           FROM user_wechat_identities w
           JOIN users u ON u.id = w.user_id
          WHERE (w.openid = ? OR (? IS NOT NULL AND w.unionid = ?)) AND u.edition = ? AND w.edition = u.edition
          LIMIT 1`,
        [normalized.openid, normalized.unionid, normalized.unionid, getConfiguredAppEdition()],
      );
    if (linked) {
      if (String(linked.phone ?? "") !== normalizedPhone) {
        throw new WechatIdentityLinkError(
          "该微信已经绑定了其他手机号账号",
          "wechat-identity-already-bound",
        );
      }
      return { user: linked, created: false, alreadyLinked: true };
    }

    let user = tx.dialect === "postgres"
      ? await tx.get(
        "SELECT id, username, email, phone FROM users WHERE phone = $1 AND edition = $2 FOR UPDATE",
        [normalizedPhone, getConfiguredAppEdition()],
      )
      : await tx.get(
        "SELECT id, username, email, phone FROM users WHERE phone = ? AND edition = ?",
        [normalizedPhone, getConfiguredAppEdition()],
      );
    let created = false;

    if (!user) {
      if (!newUser?.id || !newUser?.username || !newUser?.passwordHash) {
        throw new WechatIdentityLinkError(
          "该手机号尚未注册，请填写新账号用户名和密码",
          "wechat-new-account-details-required",
        );
      }
      const usernameTaken = tx.dialect === "postgres"
        ? await tx.get("SELECT id FROM users WHERE username = $1 AND edition = $2", [newUser.username, getConfiguredAppEdition()])
        : await tx.get("SELECT id FROM users WHERE username = ? AND edition = ?", [newUser.username, getConfiguredAppEdition()]);
      if (usernameTaken) {
        throw new WechatIdentityLinkError("用户名已被注册", "wechat-username-taken");
      }
      if (newUser.email) {
        const emailTaken = tx.dialect === "postgres"
          ? await tx.get("SELECT id FROM users WHERE email = $1 AND edition = $2", [newUser.email, getConfiguredAppEdition()])
          : await tx.get("SELECT id FROM users WHERE email = ? AND edition = ?", [newUser.email, getConfiguredAppEdition()]);
        if (emailTaken) {
          throw new WechatIdentityLinkError("邮箱已被注册", "wechat-email-taken");
        }
      }

      const edition = getConfiguredAppEdition();
      const grantUnits = initialPointGrantUnits(edition);
      if (tx.dialect === "postgres") {
        await tx.run(
          `INSERT INTO users (id, username, password_hash, email, phone, created_at, edition)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [newUser.id, newUser.username, newUser.passwordHash, newUser.email ?? null, normalizedPhone, ts, edition],
        );
        await tx.run(
          `INSERT INTO point_wallets (user_id, balance_units, created_at, updated_at)
           VALUES ($1,$2,$3,$3)`,
          [newUser.id, grantUnits, ts],
        );
        if (grantUnits > 0) {
          await tx.run(
            `INSERT INTO point_ledger
             (id, user_id, operation_id, entry_type, idempotency_key, delta_units, balance_after_units, metadata_json, created_at)
             VALUES ($1,$2,NULL,'signup_grant',$3,$4,$4,$5,$6)`,
            [crypto.randomUUID(), newUser.id, "signup_grant", grantUnits, JSON.stringify({ reason: "wechat_signup" }), ts],
          );
        }
      } else {
        await tx.run(
          `INSERT INTO users (id, username, password_hash, email, phone, created_at, edition)
           VALUES (?,?,?,?,?,?,?)`,
          [newUser.id, newUser.username, newUser.passwordHash, newUser.email ?? null, normalizedPhone, ts, edition],
        );
        await tx.run(
          `INSERT INTO point_wallets (user_id, balance_units, created_at, updated_at)
           VALUES (?,?,?,?)`,
          [newUser.id, grantUnits, ts, ts],
        );
        if (grantUnits > 0) {
          await tx.run(
            `INSERT INTO point_ledger
             (id, user_id, operation_id, entry_type, idempotency_key, delta_units, balance_after_units, metadata_json, created_at)
             VALUES (?,?,NULL,'signup_grant',?,?,?,?,?)`,
            [crypto.randomUUID(), newUser.id, "signup_grant", grantUnits, grantUnits, JSON.stringify({ reason: "wechat_signup" }), ts],
          );
        }
      }
      user = {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email ?? null,
        phone: normalizedPhone,
      };
      created = true;
    }

    const existingWechat = tx.dialect === "postgres"
      ? await tx.get("SELECT openid FROM user_wechat_identities WHERE user_id = $1", [user.id])
      : await tx.get("SELECT openid FROM user_wechat_identities WHERE user_id = ?", [user.id]);
    if (existingWechat) {
      throw new WechatIdentityLinkError(
        "该手机号对应的账号已经绑定了其他微信",
        "wechat-account-already-bound",
      );
    }

    if (tx.dialect === "postgres") {
      await tx.run(
        `INSERT INTO user_wechat_identities
         (user_id, openid, unionid, nickname, avatar_url, created_at, updated_at, edition)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7)`,
        [user.id, normalized.openid, normalized.unionid, normalized.nickname, normalized.avatarUrl, ts, getConfiguredAppEdition()],
      );
    } else {
      await tx.run(
        `INSERT INTO user_wechat_identities
         (user_id, openid, unionid, nickname, avatar_url, created_at, updated_at, edition)
         VALUES (?,?,?,?,?,?,?,?)`,
        [user.id, normalized.openid, normalized.unionid, normalized.nickname, normalized.avatarUrl, ts, ts, getConfiguredAppEdition()],
      );
    }
    return { user, created, alreadyLinked: false };
  });
}

/** Development-only helper used by the seeded test administrator. */
export async function setDevelopmentPointBalance(userId, balanceUnits) {
  const normalizedUserId = String(userId ?? "").trim();
  if (!normalizedUserId || !Number.isSafeInteger(balanceUnits) || balanceUnits < 0) {
    throw new TypeError("Development point balance requires a user id and a non-negative safe integer");
  }
  const ts = Date.now();
  if (pgPool) {
    const result = await pgPool.query(
      `UPDATE point_wallets SET balance_units = $1, updated_at = $2 WHERE user_id = $3`,
      [balanceUnits, ts, normalizedUserId],
    );
    if (result.rowCount !== 1) throw new Error("Development administrator wallet was not found");
    return;
  }
  const db = await getSqliteDb();
  const result = await db.run(
    `UPDATE point_wallets SET balance_units = ?, updated_at = ? WHERE user_id = ?`,
    [balanceUnits, ts, normalizedUserId],
  );
  if (Number(result?.changes) !== 1) throw new Error("Development administrator wallet was not found");
}

async function backfillPointWallets() {
  const ts = Date.now();
  await withDatabaseTransaction(async (tx) => {
    if (tx.dialect === "postgres") {
      await tx.run(
        `WITH created_wallets AS (
           INSERT INTO point_wallets (user_id, balance_units, created_at, updated_at)
           SELECT u.id, $1, $2, $2 FROM users u
            WHERE NOT EXISTS (SELECT 1 FROM point_wallets w WHERE w.user_id = u.id)
           ON CONFLICT (user_id) DO NOTHING
           RETURNING user_id, balance_units
         )
         INSERT INTO point_ledger
         (id, user_id, operation_id, entry_type, idempotency_key, delta_units, balance_after_units, metadata_json, created_at)
         SELECT md5(random()::text || clock_timestamp()::text || cw.user_id), cw.user_id, NULL,
                'backfill_grant', 'backfill_grant', $1, cw.balance_units, $3, $2
         FROM created_wallets cw
         ON CONFLICT (user_id, idempotency_key) DO NOTHING`,
        [INITIAL_POINT_GRANT_UNITS, ts, JSON.stringify({ reason: "existing_user_backfill" })],
      );
    } else {
      const missingUsers = await tx.all(
        `SELECT u.id FROM users u LEFT JOIN point_wallets w ON w.user_id = u.id WHERE w.user_id IS NULL`,
      );
      for (const user of missingUsers) {
        await tx.run(
          `INSERT INTO point_wallets (user_id, balance_units, created_at, updated_at) VALUES (?,?,?,?)`,
          [user.id, INITIAL_POINT_GRANT_UNITS, ts, ts],
        );
        await tx.run(
          `INSERT INTO point_ledger
           (id, user_id, operation_id, entry_type, idempotency_key, delta_units, balance_after_units, metadata_json, created_at)
           VALUES (?,?,NULL,'backfill_grant',?,?,?,?,?)`,
          [crypto.randomUUID(), user.id, "backfill_grant", INITIAL_POINT_GRANT_UNITS, INITIAL_POINT_GRANT_UNITS, JSON.stringify({ reason: "existing_user_backfill" }), ts],
        );
      }
    }
  });
}

export async function findUserByUsernameKey(username) {
  if (pgPool) {
    const r = await pgPool.query(
      `SELECT id, username, password_hash, created_at FROM users WHERE username = $1 AND edition = $2`,
      [username, getConfiguredAppEdition()]
    );
    return r.rows[0] || null;
  } else {
    const db = await getSqliteDb();
    return await db.get(
      `SELECT id, username, password_hash, created_at FROM users WHERE username = ? AND edition = ?`,
      [username, getConfiguredAppEdition()]
    );
  }
}

export async function findUserById(id) {
  if (pgPool) {
    const r = await pgPool.query(
      `SELECT id, username, created_at FROM users WHERE id = $1 AND edition = $2`,
      [id, getConfiguredAppEdition()]
    );
    return r.rows[0] || null;
  } else {
    const db = await getSqliteDb();
    return await db.get(
      `SELECT id, username, created_at FROM users WHERE id = ? AND edition = ?`,
      [id, getConfiguredAppEdition()]
    );
  }
}

export async function listAllUsers() {
  if (pgPool) {
    const r = await pgPool.query(`SELECT id, username, created_at FROM users WHERE edition = $1 ORDER BY created_at DESC`, [getConfiguredAppEdition()]);
    return r.rows;
  } else {
    const db = await getSqliteDb();
    return await db.all(`SELECT id, username, created_at FROM users WHERE edition = ? ORDER BY created_at DESC`, [getConfiguredAppEdition()]);
  }
}

// ==================== 用户偏好设置 ====================
export async function getUserPreferences(userId) {
  if (pgPool) {
    const r = await pgPool.query(
      `SELECT favorite_topics, notification_enabled FROM user_preferences WHERE user_id = $1`,
      [userId]
    );
    return r.rows[0] || null;
  } else {
    const db = await getSqliteDb();
    return await db.get(
      `SELECT favorite_topics, notification_enabled FROM user_preferences WHERE user_id = ?`,
      [userId]
    );
  }
}

export async function saveUserPreferences(userId, prefs) {
  const id = crypto.randomUUID();
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO user_preferences (id, user_id, favorite_topics, notification_enabled)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id) DO UPDATE SET
         favorite_topics = EXCLUDED.favorite_topics,
         notification_enabled = EXCLUDED.notification_enabled`,
      [id, userId, prefs.favoriteTopics || null, prefs.notificationEnabled ?? true]
    );
  } else {
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO user_preferences (id, user_id, favorite_topics, notification_enabled)
       VALUES (?,?,?,?)
       ON CONFLICT(user_id) DO UPDATE SET
         favorite_topics = excluded.favorite_topics,
         notification_enabled = excluded.notification_enabled`,
      [id, userId, prefs.favoriteTopics || null, prefs.notificationEnabled ?? true]
    );
  }
}

// ==================== 扩展功能：本地文献数据库查询 ====================

export async function findDoiRecord(doi) {
  if (!pgPool) return null;
  const r = await pgPool.query(
    `SELECT id, title, doi, authors, journal, year, publish_date, url, imported_at FROM doi_records WHERE doi = $1 LIMIT 1`,
    [doi]
  );
  return r.rows[0] || null;
}

export async function searchDoiRecords(q, limit = 50) {
  if (databaseSearchFastEnabled()) return searchDoiFast(pgPool, q, limit);

  if (!pgPool) return [];
  // 支持化学式（如 TiO2）、普通单词、中文
  const words = String(q ?? "").toLowerCase().match(/[a-z0-9\u4e00-\u9fff]{2,}/g) || [];
  const stopWords = new Set(["the", "and", "for", "with", "from", "via", "using", "based", "new", "high", "low"]);
  const keywords = [...new Set(words)].filter(w => !stopWords.has(w) && w.length >= 2).slice(0, 10);

  if (keywords.length === 0) {
    const like = `%${q.replace(/%/g, "").slice(0, 200)}%`;
    const r = await pgPool.query(
      `SELECT id, title, doi, authors, journal, year, publish_date, url FROM doi_records
       WHERE title ILIKE $1 OR authors ILIKE $2 OR journal ILIKE $3 ORDER BY year DESC NULLS LAST LIMIT $4`,
      [like, like, like, limit]
    );
    return r.rows;
  }

  const conditions = keywords.map((_, i) =>
    `(title ILIKE $${i * 3 + 1} OR authors ILIKE $${i * 3 + 2} OR journal ILIKE $${i * 3 + 3})`
  ).join(" OR ");
  const params = keywords.flatMap(k => [`%${k}%`, `%${k}%`, `%${k}%`]);
  params.push(limit);

  const sql = `SELECT id, title, doi, authors, journal, year, publish_date, url FROM doi_records WHERE ${conditions} ORDER BY year DESC NULLS LAST LIMIT $${params.length}`;
  const r = await pgPool.query(sql, params);
  return r.rows;
}

export async function searchCategoryPapers(category, q, limit = 20) {
  if (!pgPool) return [];
  const validCategories = ['chemistry_catalyst', 'materials_science', 'physics_optics', 'nano_materials', 'top_journals', 'energy_electrochem', 'computational_theory', 'metals_alloys', 'ceramics_inorganic'];
  if (!validCategories.includes(category)) return [];
  const like = `%${q.replace(/%/g, "").slice(0, 200)}%`;
  const r = await pgPool.query(
    `SELECT * FROM ${category} WHERE title ILIKE $1 OR abstract ILIKE $2 OR authors ILIKE $3 ORDER BY year DESC NULLS LAST LIMIT $4`,
    [like, like, like, limit]
  );
  return r.rows;
}

export async function searchFullPapers(q, limit = 50) {
  if (databaseSearchFastEnabled()) return searchPapersFast(pgPool, q, limit);

  if (!pgPool) return [];
  // Some material_kb snapshots use doi_records plus category tables and do
  // not contain the newer optional `papers` table. Treat that layout as a
  // supported database variant instead of failing the entire DB search.
  const tableCheck = await pgPool.query(`SELECT to_regclass('public.papers') AS table_name`);
  if (!tableCheck.rows[0]?.table_name) return [];
  const query = String(q ?? "").trim();
  const words = query.toLowerCase().match(/[a-z0-9][a-z0-9+\-]{1,}/g) || [];
  const stopWords = new Set([
    "the", "and", "for", "with", "from", "what", "which", "how", "why", "does", "do",
    "are", "is", "was", "were", "has", "have", "can", "could", "would", "about", "after",
    "please", "paper", "papers", "database", "research", "result", "results", "compare", "based",
  ]);
  const bilingualTerms = [];
  if (/铝合金/.test(query)) bilingualTerms.push("aluminum", "aluminium", "alloy");
  if (/力学性能|机械性能/.test(query)) bilingualTerms.push("mechanical", "properties");
  if (/焊接/.test(query)) bilingualTerms.push("weld", "welding");
  if (/腐蚀/.test(query)) bilingualTerms.push("corrosion");
  if (/磨损/.test(query)) bilingualTerms.push("wear");
  if (/裂纹/.test(query)) bilingualTerms.push("crack");
  if (/热处理/.test(query)) bilingualTerms.push("heat", "treatment");
  const keywords = [...new Set([...words.filter((word) => !stopWords.has(word)), ...bilingualTerms])].slice(0, 12);
  if (!keywords.length) return [];

  const fields = ["material_name", "symmetry_phase", "synthesis_method", "structure_descriptor"];
  const params = [];
  const conditions = keywords.map((keyword) => {
    const fieldConditions = fields.map((field) => {
      params.push(`%${keyword.replace(/%/g, "")}%`);
      return `${field} ILIKE $${params.length}`;
    });
    return `(${fieldConditions.join(" OR ")})`;
  });
  const queryRelevance = conditions.map((condition) => `(CASE WHEN ${condition} THEN 1 ELSE 0 END)`).join(" + ");
  params.push(Math.min(150, Math.max(1, Number(limit) || 50)));
  const r = await pgPool.query(
    `SELECT paper_id, doi, title, abstract, year, venue, journal, authors_json, category, material_name, symmetry_phase, structure_descriptor, properties, applications, synthesis_method, characterization_method, quality_control, first_author, corresponding_author, citation_count, download_count, relevance_score, credibility_score, oa_status, abs_url, pdf_url, (${queryRelevance}) AS query_relevance
       FROM papers
      WHERE ${conditions.join(" OR ")}
      ORDER BY query_relevance DESC, relevance_score DESC, citation_count DESC NULLS LAST
      LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}

export async function getPaperPdfFile(paperId) {
  if (!pgPool) return null;
  const result = await pgPool.query(
    `SELECT paper_id, filename, content_type, byte_length, sha256, pdf_data,
            relative_path, storage_kind, file_mtime_ms, file_status, parse_status
       FROM paper_pdf_files WHERE paper_id = $1 LIMIT 1`,
    [String(paperId ?? "").trim()],
  );
  return result.rows[0] || null;
}

/**
 * 查询本地 SQLite papers 表（降级）
 * 支持长查询拆分为关键词进行 OR 匹配，并按匹配关键词数量排序
 */
export async function searchLocalPapers(q, limit = 50) {
  const db = await getSqliteDb();
  const query = String(q ?? "").trim();
  const queryPapers = async (sql, params) => {
    try {
      return await db.all(sql, params);
    } catch (error) {
      // PostgreSQL deployments may intentionally omit the optional SQLite
      // papers table. In that layout SQLite is only a supplemental source, so
      // a missing table must not discard otherwise valid PostgreSQL results.
      if (/no such table:\s*papers\b/i.test(String(error?.message ?? error))) {
        return [];
      }
      throw error;
    }
  };

  // 提取关键词：支持英文单词、化学式、中文
  const words = query.toLowerCase().match(/[a-z0-9\u4e00-\u9fff]{2,}/g) || [];
  const stopWords = new Set(["the", "and", "for", "with", "from", "via", "using", "based", "new", "high", "low", "are", "was", "has", "not", "can", "use", "may", "all", "any", "this", "that", "into"]);
  const keywords = [...new Set(words)].filter(w => !stopWords.has(w) && w.length >= 2).slice(0, 10);

  // 如果没有提取到关键词，使用原始查询（可能是符号或非常短的查询）
  if (keywords.length === 0) {
    const like = `%${query.replace(/%/g, "").slice(0, 200)}%`;
    return await queryPapers(
      `SELECT paper_id, doi, title, abstract as summary, year, venue as journal, authors_json as authors, source_batch as source, created_at as published, pdf_url, abs_url, patent_number FROM papers WHERE title LIKE ? OR abstract LIKE ? OR authors_json LIKE ? ORDER BY year DESC LIMIT ?`,
      [like, like, like, limit]
    );
  }

  // 构建多关键词 OR 查询，并按匹配数量排序（匹配越多关键词越靠前）
  const matchScores = keywords.map((k, i) =>
    `(CASE WHEN title LIKE ? THEN 3 ELSE 0 END + CASE WHEN abstract LIKE ? THEN 2 ELSE 0 END + CASE WHEN authors_json LIKE ? THEN 1 ELSE 0 END)`
  ).join(" + ");

  const conditions = keywords.map(() =>
    `(title LIKE ? OR abstract LIKE ? OR authors_json LIKE ?)`
  ).join(" OR ");

  const params = keywords.flatMap(k => [`%${k}%`, `%${k}%`, `%${k}%`]);
  // 为匹配分数添加参数（需要两套参数）
  const scoreParams = keywords.flatMap(k => [`%${k}%`, `%${k}%`, `%${k}%`]);
  const allParams = [...scoreParams, ...params, limit];

  return await queryPapers(
    `SELECT paper_id, doi, title, abstract as summary, year, venue as journal, authors_json as authors, source_batch as source, created_at as published, pdf_url, abs_url, patent_number,
     (${matchScores}) as relevance_score
     FROM papers WHERE ${conditions} ORDER BY relevance_score DESC, year DESC LIMIT ?`,
    allParams
  );
}

// ==================== 扩展功能：MCP相关论文数据库 ====================

export async function saveMcpDocument({ userId, filename, filePath, fileSize, fileType, title, doi, extractedText, summary, keywords }) {
  if (!pgPool) return;
  const id = crypto.randomUUID();
  await pgPool.query(
    `INSERT INTO documents (id, filename, file_path, file_size, file_type, title, doi, upload_by, extracted_text, summary, keywords, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW(),NOW())`,
    [id, filename, filePath, fileSize, fileType, title, doi, userId, extractedText, summary, keywords]
  );
  return id;
}

export async function getMcpDocuments(userId, limit = 50) {
  if (!pgPool) return [];
  const r = await pgPool.query(
    `SELECT id, filename, title, doi, file_size, file_type, summary, keywords, created_at FROM documents WHERE upload_by = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit]
  );
  return r.rows;
}

export async function saveAnalysisResult({ userId, paperId, analysisType, result }) {
  if (!pgPool) return;
  const id = crypto.randomUUID();
  await pgPool.query(
    `INSERT INTO analysis_results (id, user_id, paper_id, analysis_type, result_json, created_at) VALUES ($1,$2,$3,$4,$5,NOW())`,
    [id, userId, paperId, analysisType, JSON.stringify(result)]
  );
  return id;
}

export async function getAnalysisResults(paperId) {
  if (!pgPool) return [];
  const r = await pgPool.query(
    `SELECT id, analysis_type, result_json, created_at FROM analysis_results WHERE paper_id = $1 ORDER BY created_at DESC`,
    [paperId]
  );
  return r.rows;
}

export async function saveRecommendation({ userId, query, recommendationType, content, confidence, reason }) {
  if (!pgPool) return;
  const id = crypto.randomUUID();
  await pgPool.query(
    `INSERT INTO recommendations (id, user_id, query, recommendation_type, content, confidence, reason, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())`,
    [id, userId, query, recommendationType, content, confidence, reason]
  );
  return id;
}

export async function getUserRecommendations(userId, limit = 50) {
  if (!pgPool) return [];
  const r = await pgPool.query(
    `SELECT id, query, recommendation_type, content, confidence, reason, is_accepted, created_at FROM recommendations WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [userId, limit]
  );
  return r.rows;
}

// ==================== 工具函数 ====================

export async function query(sql, params = []) {
  if (!pgPool) throw new Error("仅PostgreSQL模式支持原始SQL查询");
  const r = await pgPool.query(sql, params);
  return r.rows;
}

export async function getDatabaseStats() {
  if (!pgPool) return { backend: "sqlite", tables: [] };
  const tables = await pgPool.query(
    `SELECT tablename, pg_size_pretty(pg_total_relation_size(tablename::regclass)) as size FROM pg_tables WHERE schemaname = 'public' ORDER BY pg_total_relation_size(tablename::regclass) DESC LIMIT 20`
  );
  const counts = await pgPool.query(
    `SELECT tablename, n_tup_ins - n_tup_del as row_count FROM pg_stat_user_tables WHERE schemaname = 'public' ORDER BY row_count DESC NULLS LAST LIMIT 20`
  );
  return { backend: "postgresql", database: "material_kb", tables: tables.rows, rowCounts: counts.rows };
}

// ==================== 用户特征Skill相关函数 ====================

export async function saveUserSkill(userId, skillData) {
  const ts = Date.now();
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO user_skill (user_id, persona_id, favorite_keywords, downloaded_papers, answer_feedback, updated_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id) DO UPDATE SET persona_id = EXCLUDED.persona_id, favorite_keywords = EXCLUDED.favorite_keywords, downloaded_papers = EXCLUDED.downloaded_papers, answer_feedback = EXCLUDED.answer_feedback, updated_at = EXCLUDED.updated_at`,
      [userId, skillData.personaId || 'researcher', skillData.favoriteKeywords || null, skillData.downloadedPapers || null, skillData.answerFeedback || null, ts]
    );
  } else {
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO user_skill (user_id, persona_id, favorite_keywords, downloaded_papers, answer_feedback, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET persona_id = excluded.persona_id, favorite_keywords = excluded.favorite_keywords, downloaded_papers = excluded.downloaded_papers, answer_feedback = excluded.answer_feedback, updated_at = excluded.updated_at`,
      [userId, skillData.personaId || 'researcher', skillData.favoriteKeywords || null, skillData.downloadedPapers || null, skillData.answerFeedback || null, ts]
    );
  }
}

export async function getUserSkill(userId) {
  if (pgPool) {
    const r = await pgPool.query(`SELECT user_id, persona_id, favorite_keywords, downloaded_papers, answer_feedback, updated_at FROM user_skill WHERE user_id = $1`, [userId]);
    return r.rows[0] || null;
  } else {
    const db = await getSqliteDb();
    return await db.get(`SELECT user_id, persona_id, favorite_keywords, downloaded_papers, answer_feedback, updated_at FROM user_skill WHERE user_id = ?`, [userId]);
  }
}

export async function recordDownloadedPaper(userId, paperData) {
  const ts = Date.now();
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO user_downloaded_paper (user_id, paper_id, paper_title, doi, download_source, ts) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (user_id, paper_id) DO NOTHING`,
      [userId, paperData.paperId, paperData.title || null, paperData.doi || null, paperData.source || null, ts]
    );
  } else {
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO user_downloaded_paper (user_id, paper_id, paper_title, doi, download_source, ts) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id, paper_id) DO NOTHING`,
      [userId, paperData.paperId, paperData.title || null, paperData.doi || null, paperData.source || null, ts]
    );
  }
}

export async function getUserDownloadedPapers(userId, limit = 50) {
  if (pgPool) {
    const r = await pgPool.query(`SELECT id, paper_id, paper_title, doi, download_source, ts FROM user_downloaded_paper WHERE user_id = $1 ORDER BY ts DESC LIMIT $2`, [userId, limit]);
    return r.rows;
  } else {
    const db = await getSqliteDb();
    return await db.all(`SELECT id, paper_id, paper_title, doi, download_source, ts FROM user_downloaded_paper WHERE user_id = ? ORDER BY ts DESC LIMIT ?`, [userId, limit]);
  }
}

export async function recordAnswerFeedback(userId, feedbackData) {
  const ts = Date.now();
  if (pgPool) {
    await pgPool.query(
      `INSERT INTO user_answer_feedback (user_id, query, answer, feedback_value, ts) VALUES ($1,$2,$3,$4,$5)`,
      [userId, feedbackData.query || null, feedbackData.answer || null, feedbackData.value, ts]
    );
  } else {
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO user_answer_feedback (user_id, query, answer, feedback_value, ts) VALUES (?,?,?,?,?)`,
      [userId, feedbackData.query || null, feedbackData.answer || null, feedbackData.value, ts]
    );
  }
}

export async function getUserAnswerFeedback(userId, limit = 50) {
  if (pgPool) {
    const r = await pgPool.query(`SELECT id, query, answer, feedback_value, ts FROM user_answer_feedback WHERE user_id = $1 ORDER BY ts DESC LIMIT $2`, [userId, limit]);
    return r.rows;
  } else {
    const db = await getSqliteDb();
    return await db.all(`SELECT id, query, answer, feedback_value, ts FROM user_answer_feedback WHERE user_id = ? ORDER BY ts DESC LIMIT ?`, [userId, limit]);
  }
}

export async function updateUserInfo(userId, userInfo) {
  if (pgPool) {
    const fields = [];
    const values = [];
    let idx = 1;
    if (userInfo.email !== undefined) { fields.push(`email = $${idx++}`); values.push(userInfo.email); }
    if (userInfo.phone !== undefined) { fields.push(`phone = $${idx++}`); values.push(userInfo.phone); }
    if (fields.length === 0) return;
    values.push(userId, getConfiguredAppEdition());
    await pgPool.query(`UPDATE users SET ${fields.join(', ')} WHERE id = $${idx} AND edition = $${idx + 1}`, values);
  } else {
    const db = await getSqliteDb();
    const fields = [];
    const values = [];
    if (userInfo.email !== undefined) { fields.push('email = ?'); values.push(userInfo.email); }
    if (userInfo.phone !== undefined) { fields.push('phone = ?'); values.push(userInfo.phone); }
    if (fields.length === 0) return;
    values.push(userId, getConfiguredAppEdition());
    await db.run(`UPDATE users SET ${fields.join(', ')} WHERE id = ? AND edition = ?`, values);
  }
}

export async function updateUserPassword(userId, passwordHash) {
  const normalizedUserId = String(userId ?? "").trim();
  const normalizedHash = String(passwordHash ?? "");
  if (!normalizedUserId || !normalizedHash) return false;
  return withDatabaseTransaction(async (tx) => {
    const result = tx.dialect === "postgres"
      ? await tx.run("UPDATE users SET password_hash = $1 WHERE id = $2 AND edition = $3", [normalizedHash, normalizedUserId, getConfiguredAppEdition()])
      : await tx.run("UPDATE users SET password_hash = ? WHERE id = ? AND edition = ?", [normalizedHash, normalizedUserId, getConfiguredAppEdition()]);
    return Number(result?.changes ?? 0) > 0;
  });
}

export async function findUserByPhone(phone) {
  if (pgPool) {
    const r = await pgPool.query('SELECT id, username, email, phone, password_hash, created_at FROM users WHERE phone = $1 AND edition = $2', [phone, getConfiguredAppEdition()]);
    return r.rows[0] || null;
  } else {
    const db = await getSqliteDb();
    return await db.get('SELECT id, username, email, phone, password_hash, created_at FROM users WHERE phone = ? AND edition = ?', [phone, getConfiguredAppEdition()]);
  }
}

export async function findUserByEmail(email) {
  if (pgPool) {
    const r = await pgPool.query('SELECT id, username, email, phone, created_at FROM users WHERE email = $1 AND edition = $2', [email, getConfiguredAppEdition()]);
    return r.rows[0] || null;
  } else {
    const db = await getSqliteDb();
    return await db.get('SELECT id, username, email, phone, created_at FROM users WHERE email = ? AND edition = ?', [email, getConfiguredAppEdition()]);
  }
}

export function normalizeUsernameKey(raw) {
  return String(raw ?? "").toLowerCase().trim();
}

// ==================== 缺失的补充函数 ====================

let databaseReady = false;

export function isDatabaseReady() {
  return databaseReady;
}

/** PostgreSQL papers（保留检索来源、落地页和 PDF 下载信息） */
async function upsertPapersPostgres(rows, sourceBatch = "") {
  if (!pgPool || !Array.isArray(rows) || rows.length === 0) return { ok: 0, fail: 0 };
  let ok = 0;
  let fail = 0;
  const ts = Date.now();
  for (const row of rows) {
    try {
      await pgPool.query(
        `INSERT INTO papers (
           paper_id, doi, title, abstract, year, venue, journal, oa_status,
           source_batch, created_at, updated_at, arxiv_id, authors_json,
           abs_url, pdf_url, patent_number
         )
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (paper_id) DO UPDATE SET
           doi = COALESCE(NULLIF(EXCLUDED.doi, ''), papers.doi),
           title = CASE
             WHEN NULLIF(BTRIM(EXCLUDED.title), '') IS NOT NULL THEN EXCLUDED.title
             ELSE papers.title
           END,
           abstract = CASE
             WHEN LENGTH(COALESCE(EXCLUDED.abstract, '')) >= LENGTH(COALESCE(papers.abstract, ''))
               THEN EXCLUDED.abstract
             ELSE papers.abstract
           END,
           year = COALESCE(EXCLUDED.year, papers.year),
           venue = COALESCE(NULLIF(EXCLUDED.venue, ''), papers.venue),
           journal = COALESCE(NULLIF(EXCLUDED.journal, ''), papers.journal),
           oa_status = COALESCE(NULLIF(EXCLUDED.oa_status, ''), papers.oa_status),
           source_batch = CASE
             WHEN papers.pdf_url LIKE 'db-pdf:%' THEN papers.source_batch
             ELSE COALESCE(NULLIF(EXCLUDED.source_batch, ''), papers.source_batch)
           END,
           updated_at = EXCLUDED.updated_at,
           arxiv_id = COALESCE(NULLIF(EXCLUDED.arxiv_id, ''), papers.arxiv_id),
           authors_json = CASE
             WHEN EXCLUDED.authors_json IS NULL
               OR BTRIM(EXCLUDED.authors_json) IN ('', '[]') THEN papers.authors_json
             ELSE EXCLUDED.authors_json
           END,
           abs_url = COALESCE(NULLIF(EXCLUDED.abs_url, ''), papers.abs_url),
           pdf_url = CASE
             WHEN papers.pdf_url LIKE 'db-pdf:%' THEN papers.pdf_url
             ELSE COALESCE(NULLIF(EXCLUDED.pdf_url, ''), papers.pdf_url)
           END,
           patent_number = COALESCE(NULLIF(EXCLUDED.patent_number, ''), papers.patent_number)`,
        [
          row.paper_id,
          row.doi || null,
          row.title || "",
          row.abstract || "",
          row.year || null,
          row.venue || row.journal || "Web",
          row.journal || row.venue || "Web",
          row.oa_status || null,
          row.source_batch || sourceBatch || null,
          row.created_at || ts,
          ts,
          row.arxiv_id || null,
          row.authors_json || "[]",
          row.abs_url || null,
          row.pdf_url || null,
          row.patentNumber || row.patent_number || null,
        ],
      );
      ok++;
    } catch (e) {
      fail++;
      if (fail <= 3) console.warn("[upsertPapers] PostgreSQL skip:", e.message, row.paper_id);
    }
  }
  return { ok, fail };
}

/** 批量插入或更新 papers 表；PostgreSQL 与 SQLite 模式互斥，避免双进程争用 sql.js。 */
export async function upsertPapers(rows, sourceBatch = "") {
  if (!Array.isArray(rows) || rows.length === 0) return;
  if (pgPool) {
    const pg = await upsertPapersPostgres(rows, sourceBatch);
    if (pg.ok) console.log(`[upsertPapers] PostgreSQL synced ${pg.ok} row(s)`);
    return;
  }

  const db = await getSqliteDb();
  for (const row of rows) {
    try {
      await db.run(
        `INSERT INTO papers (paper_id, doi, title, abstract, year, venue, oa_status, source_batch, created_at, updated_at, arxiv_id, authors_json, abs_url, pdf_url, patent_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(paper_id) DO UPDATE SET
           doi = excluded.doi,
           title = excluded.title,
           abstract = excluded.abstract,
           year = excluded.year,
           venue = excluded.venue,
           oa_status = excluded.oa_status,
           source_batch = excluded.source_batch,
           updated_at = excluded.updated_at,
           arxiv_id = excluded.arxiv_id,
           authors_json = excluded.authors_json,
           abs_url = excluded.abs_url,
           pdf_url = excluded.pdf_url,
           patent_number = excluded.patent_number`,
        [
          row.paper_id,
          row.doi || null,
          row.title || "",
          row.abstract || "",
          row.year || null,
          row.venue || null,
          row.oa_status || null,
          sourceBatch,
          row.created_at || Date.now(),
          Date.now(),
          row.arxiv_id || null,
          row.authors_json || "[]",
          row.abs_url || null,
          row.pdf_url || null,
          row.patentNumber || row.patent_number || null,
        ]
      );
    } catch (e) {
      console.warn("[upsertPapers] skip row:", e.message, row.paper_id);
    }
  }
}

/** 记录查询日志 */
export async function logQuery({ userId, query, filters, resultCount, latencyMs }) {
  try {
    if (pgPool) {
      await pgPool.query(
        `INSERT INTO query_log (user_id, query, filters, result_count, latency_ms, ts) VALUES ($1,$2,$3,$4,$5,$6)`,
        [userId || null, query || "", JSON.stringify(filters || {}), resultCount || 0, latencyMs || 0, Date.now()],
      );
      return;
    }
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO query_log (user_id, query, filters, result_count, latency_ms, ts) VALUES (?, ?, ?, ?, ?, ?)`,
      [userId || null, query || "", JSON.stringify(filters || {}), resultCount || 0, latencyMs || 0, Date.now()],
    );
  } catch (e) {
    // query_log 表可能不存在，静默忽略
  }
}

/** 插入反馈 */
export async function insertFeedback({ messageId, userId, channel, value }) {
  try {
    if (pgPool) {
      await pgPool.query(
        `INSERT INTO feedback (message_id, user_id, channel, value, ts) VALUES ($1,$2,$3,$4,$5)`,
        [messageId, userId || null, channel || "", value, Date.now()],
      );
      return;
    }
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO feedback (message_id, user_id, channel, value, ts) VALUES (?, ?, ?, ?, ?)`,
      [messageId, userId || null, channel || "", value, Date.now()],
    );
  } catch (e) {
    // feedback 表可能不存在，静默忽略
  }
}

/** 记录 PDF 下载 */
export async function logPdfDownload(userId, paperId) {
  try {
    const db = await getSqliteDb();
    await db.run(
      `INSERT INTO pdf_download_log (user_id, paper_id, ts) VALUES (?, ?, ?)`,
      [userId || null, paperId, Date.now()]
    );
  } catch (e) {
    // pdf_download_log 表可能不存在，静默忽略
  }
}

/** 统计某时间后的 PDF 下载数 */
export async function countPdfDownloadsSince(userId, sinceMs) {
  try {
    const db = await getSqliteDb();
    const row = await db.get(
      `SELECT COUNT(*) as count FROM pdf_download_log WHERE user_id = ? AND ts >= ?`,
      [userId || null, sinceMs]
    );
    return row?.count || 0;
  } catch (e) {
    return 0;
  }
}

function normalizeChatEdition(edition) {
  return edition === "enterprise" || edition === "finance" ? edition : "school";
}

function parseChatSessionsJson(sessionsJson) {
  try {
    const parsed = JSON.parse(String(sessionsJson ?? "[]"));
    return Array.isArray(parsed)
      ? parsed.filter((session) => session && typeof session === "object" && !Array.isArray(session) && String(session.id ?? "").trim())
      : [];
  } catch {
    return [];
  }
}

function hasValidChatSessionsJson(sessionsJson) {
  try {
    return Array.isArray(JSON.parse(String(sessionsJson ?? "[]")));
  } catch {
    return false;
  }
}

function chatSessionItemsFromJson(sessionsJson, fallbackUpdatedAt = Date.now()) {
  return parseChatSessionsJson(sessionsJson).map((session) => ({
    id: String(session.id).trim(),
    json: JSON.stringify(session),
    updatedAt: Number(session.updatedAt) || fallbackUpdatedAt,
  }));
}

async function readChatSessionItems(tx, userId, edition, legacySessionsJson = "[]") {
  const rows = await tx.all(
    tx.dialect === "postgres"
      ? `SELECT session_id, session_json, updated_at
         FROM user_chat_session_items
         WHERE user_id = $1 AND edition = $2
         ORDER BY updated_at DESC, session_id DESC`
      : `SELECT session_id, session_json, updated_at
         FROM user_chat_session_items
         WHERE user_id = ? AND edition = ?
         ORDER BY updated_at DESC, session_id DESC`,
    [userId, edition],
  );
  if (rows.length) {
    return rows.map((row) => {
      try { return JSON.parse(row.session_json); } catch { return null; }
    }).filter(Boolean);
  }
  // Compatibility fallback for a legacy row that has not been migrated yet.
  return parseChatSessionsJson(legacySessionsJson);
}

/** Split legacy one-row histories into user/edition/session rows. */
async function migrateLegacyChatSessionItems() {
  await withDatabaseTransaction(async (tx) => {
    const rows = await tx.all(
      tx.dialect === "postgres"
        ? `SELECT user_id, 'school' AS edition, sessions_json, updated_at, 0 AS source_order
           FROM user_chat_sessions
           UNION ALL
           SELECT user_id, edition, sessions_json, updated_at, 1 AS source_order
           FROM user_chat_sessions_by_edition
           ORDER BY user_id, edition, source_order`
        : `SELECT user_id, 'school' AS edition, sessions_json, updated_at, 0 AS source_order
           FROM user_chat_sessions
           UNION ALL
           SELECT user_id, edition, sessions_json, updated_at, 1 AS source_order
           FROM user_chat_sessions_by_edition
           ORDER BY user_id, edition, source_order`,
    );
    for (const row of rows) {
      for (const item of chatSessionItemsFromJson(row.sessions_json, Number(row.updated_at) || Date.now())) {
        await tx.run(
          tx.dialect === "postgres"
            ? `INSERT INTO user_chat_session_items
                 (user_id, edition, session_id, session_json, updated_at)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (user_id, edition, session_id) DO UPDATE SET
                 session_json = EXCLUDED.session_json, updated_at = EXCLUDED.updated_at
               WHERE EXCLUDED.updated_at >= user_chat_session_items.updated_at`
            : `INSERT INTO user_chat_session_items
                 (user_id, edition, session_id, session_json, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(user_id, edition, session_id) DO UPDATE SET
                 session_json = excluded.session_json, updated_at = excluded.updated_at
               WHERE excluded.updated_at >= user_chat_session_items.updated_at`,
          [row.user_id, row.edition, item.id, item.json, item.updatedAt],
        );
      }
      if (hasValidChatSessionsJson(row.sessions_json)) {
        await tx.run(
          tx.dialect === "postgres"
            ? `UPDATE user_chat_sessions_by_edition
               SET sessions_json = '[]', schema_version = 3
               WHERE user_id = $1 AND edition = $2`
            : `UPDATE user_chat_sessions_by_edition
               SET sessions_json = '[]', schema_version = 3
               WHERE user_id = ? AND edition = ?`,
          [row.user_id, row.edition],
        );
        if (row.edition === "school") {
          await tx.run(
            tx.dialect === "postgres"
              ? `UPDATE user_chat_sessions
                 SET sessions_json = '[]', schema_version = 3
                 WHERE user_id = $1`
              : `UPDATE user_chat_sessions
                 SET sessions_json = '[]', schema_version = 3
                 WHERE user_id = ?`,
            [row.user_id],
          );
        }
      }
    }
  });
}

async function chatSessionConflict(tx, userId, edition, current) {
  return {
    ok: false,
    conflict: true,
    revision: Number(current.revision) || 0,
    sessions_json: JSON.stringify(await readChatSessionItems(tx, userId, edition, current.sessions_json)),
    deletedSessionIds: await chatDeletions(tx,userId,edition),
    updatedAt: Number(current.updated_at) || 0,
  };
}

/** 读取用户聊天会话（每个会话独立存储，用户和版本严格隔离） */
export async function getUserChatSessions(userId, edition = "school", knownRevision = null) {
  if (!userId || userId === "anonymous") return null;
  const normalizedEdition = normalizeChatEdition(edition);
  try {
    if (pgPool) {
      const meta = await pgPool.query(
        `SELECT sessions_json, updated_at, revision, schema_version
         FROM user_chat_sessions_by_edition WHERE user_id = $1 AND edition = $2`,
        [userId, normalizedEdition],
      );
      if (!meta.rows.length) return null;
      if (knownRevision === Number(meta.rows[0].revision)) return { notModified: true, revision: knownRevision };
      const items = await readChatSessionItems({ dialect: "postgres", all: async (sql, params) => (await pgPool.query(sql, params)).rows }, userId, normalizedEdition, meta.rows[0].sessions_json);
      return {
        sessionsJson: JSON.stringify(items),
        deletedSessionIds: await chatDeletions({dialect:"postgres",all:async(sql,p)=>(await pgPool.query(sql,p)).rows},userId,normalizedEdition),
        updatedAt: Number(meta.rows[0].updated_at) || 0,
        revision: Number(meta.rows[0].revision) || 0,
        schemaVersion: Math.max(Number(meta.rows[0].schema_version) || 1, 3),
      };
    }
    const db = await getSqliteDb();
    const row = await db.get(
      `SELECT sessions_json, updated_at, revision, schema_version
       FROM user_chat_sessions_by_edition WHERE user_id = ? AND edition = ?`,
      [userId, normalizedEdition],
    );
    if (!row) return null;
    if (knownRevision === Number(row.revision)) return { notModified: true, revision: knownRevision };
    const items = await readChatSessionItems(db, userId, normalizedEdition, row.sessions_json);
    return {
      sessionsJson: JSON.stringify(items),
      deletedSessionIds: await chatDeletions(db,userId,normalizedEdition),
      updatedAt: Number(row.updated_at) || 0,
      revision: Number(row.revision) || 0,
      schemaVersion: Math.max(Number(row.schema_version) || 1, 3),
    };
  } catch (e) {
    console.warn("[db] getUserChatSessions failed", e?.message || e);
    throw e;
  }
}

/** 保存用户聊天会话；数据库按 user_id + edition + session_id 独立保存。 */
export async function saveUserChatSessions(
  userId,
  sessionsJson,
  updatedAt = Date.now(),
  baseRevision = null,
  edition = "school",
  deletedSessionIds = [],
) {
  if (!userId || userId === "anonymous") return { ok: false };
  const normalizedEdition = normalizeChatEdition(edition);
  const serverTs = Date.now();
  const isConditional = typeof baseRevision === "number" && Number.isFinite(baseRevision) && baseRevision >= 0;
  let items;
  try {
    items = chatSessionItemsFromJson(sessionsJson, serverTs);
    if (!Array.isArray(items)) return { ok: false };
    const deletedIds = Array.isArray(deletedSessionIds)
      ? [...new Set(deletedSessionIds.map((id) => String(id ?? "").trim()).filter(Boolean))]
      : [];
    return await withDatabaseTransaction(async (tx) => {
      const current = await lockChatOwner(tx,userId,normalizedEdition,serverTs);
      if (isConditional && Number(current.revision)!==baseRevision) return chatSessionConflict(tx,userId,normalizedEdition,current);
      const merged=[]; let changed=false;
      for (const item of items) {
        const saved=await mergeChatItem(tx,userId,normalizedEdition,JSON.parse(item.json));
        if(saved){ merged.push(saved.session);changed ||= saved.changed; }
      }
      for(const id of deletedIds){
        const insert=await tx.run(tx.dialect==='postgres'
          ? 'INSERT INTO user_chat_session_deletions(user_id,edition,session_id,deleted_at) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING'
          : 'INSERT INTO user_chat_session_deletions(user_id,edition,session_id,deleted_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',[userId,normalizedEdition,id,serverTs]);
        changed ||= (insert.changes||0)>0;
        await tx.run(tx.dialect==='postgres'?'DELETE FROM user_chat_session_items WHERE user_id=$1 AND edition=$2 AND session_id=$3':'DELETE FROM user_chat_session_items WHERE user_id=? AND edition=? AND session_id=?',[userId,normalizedEdition,id]);
      }
      if(changed) await bumpChatRevision(tx,userId,normalizedEdition,serverTs);
      return {ok:true,revision:Number(current.revision)+(changed?1:0),updatedAt:changed?serverTs:Number(current.updated_at),sessions:merged.filter(s=>!deletedIds.includes(s.id)),deletedSessionIds:await chatDeletions(tx,userId,normalizedEdition)};
    });
  } catch (e) {
    console.warn("[db] saveUserChatSessions failed", e?.message || e);
    return { ok: false };
  }
}

/** 将游客临时会话原子合并到正式账号并清理游客会话，避免注册/登录后试用记录丢失。 */
export async function migrateUserChatSessions(fromUserId, toUserId, edition = "school") {
  const sourceId = String(fromUserId ?? "").trim();
  const targetId = String(toUserId ?? "").trim();
  if (!sourceId || !targetId || sourceId === targetId || sourceId === "anonymous" || targetId === "anonymous") {
    return { ok: true, migratedCount: 0 };
  }
  const normalizedEdition = normalizeChatEdition(edition);
  const serverTs = Date.now();
  try {
    return await withDatabaseTransaction(async (tx) => {
      const sourceMeta = await tx.get(
        tx.dialect === "postgres"
          ? "SELECT sessions_json FROM user_chat_sessions_by_edition WHERE user_id = $1 AND edition = $2 FOR UPDATE"
          : "SELECT sessions_json FROM user_chat_sessions_by_edition WHERE user_id = ? AND edition = ?",
        [sourceId, normalizedEdition],
      );
      const sourceItems = await readChatSessionItems(tx, sourceId, normalizedEdition, sourceMeta?.sessions_json ?? null);
      if (!sourceItems.length) {
        return { ok: true, migratedCount: 0 };
      }
      await lockChatOwner(tx, targetId, normalizedEdition, serverTs);
      let migratedCount = 0;
      let changed = false;
      for (const session of sourceItems) {
        if (!session || typeof session !== "object" || !session.id) continue;
        const saved = await mergeChatItem(tx, targetId, normalizedEdition, session);
        if (saved) {
          migratedCount += 1;
          changed ||= saved.changed;
        }
      }
      if (changed) await bumpChatRevision(tx, targetId, normalizedEdition, serverTs);
      for (const table of ["user_chat_session_items", "user_chat_session_deletions", "user_chat_sessions_by_edition"]) {
        await tx.run(
          tx.dialect === "postgres"
            ? `DELETE FROM ${table} WHERE user_id = $1 AND edition = $2`
            : `DELETE FROM ${table} WHERE user_id = ? AND edition = ?`,
          [sourceId, normalizedEdition],
        );
      }
      return { ok: true, migratedCount };
    });
  } catch (e) {
    console.warn("[db] migrateUserChatSessions failed", e?.message || e);
    return { ok: false, migratedCount: 0 };
  }
}
