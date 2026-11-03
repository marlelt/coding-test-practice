// 実際のNext.js/Auth.js/Prisma/PostgreSQLを使用する。モックで競合の成功とは扱わない。
import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, createHmac } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createServer } from "node:net";
import pg from "pg";
import { hash, argon2id } from "argon2";
import { encode, decode } from "next-auth/jwt";

const { Client } = pg;
const databaseName = `auth_test_${randomBytes(8).toString("hex")}`;
const authSecret = randomBytes(32).toString("hex");
const hmacSecret = randomBytes(32).toString("hex");
const password = "Test-password-for-auth-only!";
const email = "login@example.invalid";
const hmac = (value) => createHmac("sha256", hmacSecret).update(value).digest("hex");
let admin, db, app, baseUrl, passwordHash;
let logs = "";
let developmentDatabaseName, createdDatabaseName;
const processes = [];
const cleanupTimeout = Symbol("cleanup timeout");

function verifyTestDatabaseName(target) {
  if (!developmentDatabaseName || target !== databaseName ||
      !/^auth_test_[0-9a-f]{16}$/.test(target) || target === developmentDatabaseName) {
    throw new Error("テストDB名の安全確認に失敗しました。DB操作を中止します。");
  }
}

async function verifyTestConnection(connection) {
  verifyTestDatabaseName(databaseName);
  const result = await connection.query('SELECT current_database() AS name');
  if (result.rows[0]?.name !== databaseName) {
    throw new Error("テストDBへの接続先が一致しません。DB操作を中止します。");
  }
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onExit = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.removeListener("exit", onExit); resolve(false); }, timeoutMs);
    child.once("exit", onExit);
  });
}

async function stopProcess(child) {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  // 終了済みとの競合やシグナル送信失敗でも、強制停止を試みる。
  try { child.kill("SIGTERM"); } catch { /* 下の終了確認と強制停止へ進む。 */ }
  if (await waitForExit(child, 3000)) return;
  try { child.kill("SIGKILL"); } catch { /* 終了しなければ時間制限後に失敗として報告する。 */ }
  if (!await waitForExit(child, 2000)) throw cleanupTimeout;
}

async function withCleanupTimeout(action) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(action),
      new Promise((_, reject) => { timer = setTimeout(() => reject(cleanupTimeout), 5000); }),
    ]);
  } finally { clearTimeout(timer); }
}

function cleanupFailureReason(error) {
  if (error === cleanupTimeout) return "終了待機がタイムアウトしました";
  // 元のmessage・stack・接続URLは出力せず、既知のエラーコードのみ分類する。
  switch (error?.code) {
    case "42501": return "権限が不足しています";
    case "55006": return "対象DBへの接続が残っています";
    case "57014": return "DB処理がタイムアウトまたはキャンセルされました";
    case "ECONNREFUSED":
    case "ECONNRESET":
    case "57P01": return "DB接続に失敗、または接続が切断されました";
    default: return "処理に失敗しました（機密保護のため内部詳細は省略）";
  }
}

async function startApp(databaseUrl) {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "-p", String(port)], {
    env: { ...process.env, DATABASE_URL: databaseUrl, AUTH_SECRET: authSecret,
      AUTH_LOGIN_HMAC_SECRET: hmacSecret, AUTH_TRUST_HOST: "true", NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let spawnFailed = false;
  child.on("error", () => { spawnFailed = true; });
  processes.push(child);
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { logs += chunk.toString(); });
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (spawnFailed || child.exitCode !== null) throw new Error("Test Next.js process exited");
    try { if ((await fetch(`${url}/api/auth/csrf`)).ok) return { child, url }; } catch {}
    await delay(100);
  }
  throw new Error("Test Next.js startup timed out");
}

function browser(url = baseUrl) {
  const cookies = new Map();
  async function request(path, options = {}) {
    const response = await fetch(url + path, { ...options, redirect: "manual", headers: {
      ...options.headers, cookie: [...cookies].map(([k, v]) => `${k}=${v}`).join("; "),
    } });
    for (const value of response.headers.getSetCookie()) {
      const pair = value.split(";")[0];
      const equals = pair.indexOf("=");
      cookies.set(pair.slice(0, equals), pair.slice(equals + 1));
    }
    return response;
  }
  async function post(path, values) {
    const csrf = await (await request("/api/auth/csrf")).json();
    const response = await request(path, { method: "POST", headers: {
      "content-type": "application/x-www-form-urlencoded", "x-auth-return-redirect": "1",
    }, body: new URLSearchParams({ csrfToken: csrf.csrfToken, callbackUrl: url, ...values }) });
    assert.equal(response.status, 200);
    return (await response.json()).url;
  }
  return { cookies, request, post, login: (mail = email, pass = password) => post("/api/auth/callback/credentials", { email: mail, password: pass }) };
}

async function reset() {
  await verifyTestConnection(db);
  await db.query('DELETE FROM login_attempt_limits');
  await db.query('UPDATE users SET deleted_at = NULL, password_hash = $1 WHERE email = $2', [passwordHash, email]);
}
async function limit(mail = email) {
  return (await db.query('SELECT * FROM login_attempt_limits WHERE email_hmac = $1', [hmac(mail)])).rows[0];
}
const code = (url) => new URL(url).searchParams.get("code");

before(async () => {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required for PostgreSQL integration tests");
  admin = new Client({ connectionString: process.env.DATABASE_URL,
    connectionTimeoutMillis: 2000, query_timeout: 10000, statement_timeout: 10000 });
  await admin.connect();
  developmentDatabaseName = (await admin.query('SELECT current_database() AS name')).rows[0]?.name;
  verifyTestDatabaseName(databaseName);
  // 名前は固定プレフィックスとランダムな16進数のみ。既存DBは使用・削除しない。
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  createdDatabaseName = databaseName;
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${databaseName}`;
  db = new Client({ connectionString: url.toString(), connectionTimeoutMillis: 2000,
    query_timeout: 5000, statement_timeout: 5000 });
  await db.connect();
  // 同じURLをマイグレーションとNext.jsへ渡す前に、実際の接続先を確認する。
  await verifyTestConnection(db);
  try {
    execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
      env: { ...process.env, DATABASE_URL: url.toString() }, stdio: "pipe", timeout: 30000,
    });
  } catch { throw new Error("Test database migration failed (details omitted)"); }
  await verifyTestConnection(db);
  passwordHash = await hash(password, { type: argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 });
  await db.query('INSERT INTO users (email, password_hash, updated_at) VALUES ($1, $2, CURRENT_TIMESTAMP)', [email, passwordHash]);
  app = await startApp(url.toString());
  baseUrl = app.url;
}, { timeout: 60000 });

after(async () => {
  const failures = [];
  async function cleanup(step, action) {
    try { await action(); } catch (error) {
      failures.push(`${step}: ${cleanupFailureReason(error)}`);
    }
  }
  for (const [index, child] of processes.entries()) {
    await cleanup(`Next.jsプロセス${index + 1}の停止`, () => stopProcess(child));
  }
  if (db) await cleanup("テストDB接続の終了", () => withCleanupTimeout(() => db.end()));
  if (createdDatabaseName) await cleanup("テストDB削除（対象名の安全確認を含む）", async () => {
    verifyTestDatabaseName(createdDatabaseName);
    await withCleanupTimeout(() => admin.query(`DROP DATABASE "${createdDatabaseName}" WITH (FORCE)`));
  });
  if (admin) await cleanup("管理用接続の終了", () => withCleanupTimeout(() => admin.end()));
  await cleanup("ログの機密情報検査", async () => {
    for (const secret of [authSecret, hmacSecret, password, passwordHash]) {
      if (secret) assert.equal(logs.includes(secret), false, "機密情報をログへ含めない");
    }
  });
  if (failures.length) {
    // DB名は本実行で生成した識別子のみ。元例外をcause等にも含めない。
    throw new Error(`テストDB ${databaseName} の後片付け・検査に失敗しました。\n${failures.join("\n")}`);
  }
});

test("正常ログイン、JWTの発行・7日間の有効期間、セッション、ログアウト", async () => {
  await reset();
  const client = browser();
  assert.equal(code(await client.login()), null);
  const session = await (await client.request("/api/auth/session")).json();
  assert.match(session.user.id, /^[1-9]\d*$/);
  assert.equal(session.user.email, email);
  assert.equal(JSON.stringify(session).includes("password"), false);
  const salt = "authjs.session-token";
  const token = await decode({ token: client.cookies.get(salt), secret: authSecret, salt });
  assert.equal(token.sub, session.user.id);
  assert.equal(token.exp - token.iat, 7 * 24 * 60 * 60);
  assert.deepEqual(Object.keys(token).sort(), ["email", "exp", "iat", "jti", "name", "sub"]);
  assert.equal(code(await client.post("/api/auth/signout", {})), null);
  assert.deepEqual(await (await client.request("/api/auth/session")).json(), null);
});

test("誤パスワード5回目でロック、正しいパスワードでも拒否し解除時刻を延長しない", async () => {
  await reset();
  for (let i = 1; i <= 5; i++) {
    assert.equal(code(await browser().login(email, "wrong")), "invalid_credentials");
    const row = await limit();
    assert.equal(row.failed_attempts, i);
    assert.equal(row.locked_until !== null, i === 5);
    if (i === 5) assert.ok(Math.abs(row.locked_until - row.updated_at - 900000) < 1000);
  }
  const before = await limit();
  const client = browser();
  assert.equal(code(await client.login()), "invalid_credentials");
  assert.deepEqual(await limit(), before);
  assert.equal(client.cookies.has("authjs.session-token"), false);
  assert.deepEqual(await (await client.request("/api/auth/session")).json(), null);
});

test("ロック前の成功で失敗回数をリセットし、Prisma更新でもupdated_atが進む", async () => {
  await reset();
  await browser().login(email, "wrong");
  const before = await limit();
  assert.equal(code(await browser().login(`  ${email.toUpperCase()}  `)), null);
  const row = await limit();
  assert.equal(row.failed_attempts, 0);
  assert.equal(row.locked_until, null);
  assert.ok(row.updated_at > before.updated_at);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM login_attempt_limits')).rows[0].n, 1);
});

test("未登録・論理削除・パスワード未設定ユーザーも同じ失敗とロックになる", async () => {
  for (const kind of ["unknown", "deleted", "unset"]) {
    await reset();
    const mail = kind === "unknown" ? "unknown@example.invalid" : email;
    if (kind === "deleted") await db.query('UPDATE users SET deleted_at = CURRENT_TIMESTAMP WHERE email = $1', [email]);
    if (kind === "unset") await db.query('UPDATE users SET password_hash = NULL WHERE email = $1', [email]);
    for (let i = 0; i < 5; i++) assert.equal(code(await browser().login(mail)), "invalid_credentials");
    assert.equal((await limit(mail)).failed_attempts, 5);
    assert.ok((await limit(mail)).locked_until);
  }
});

test("集計期間経過とロック解除後は、新しい失敗1回目として扱う", async () => {
  for (const locked of [false, true]) {
    await reset();
    await db.query(`INSERT INTO login_attempt_limits (email_hmac, failed_attempts, window_started_at, locked_until, updated_at)
      VALUES ($1, $2, clock_timestamp() - interval '16 minutes',
        CASE WHEN $3::boolean THEN clock_timestamp() - interval '1 second' ELSE NULL END, clock_timestamp())`,
    [hmac(email), locked ? 5 : 4, locked]);
    assert.equal(code(await browser().login(email, "wrong")), "invalid_credentials");
    assert.equal((await limit()).failed_attempts, 1);
    assert.equal((await limit()).locked_until, null);
  }
});

test("同一メールへの並列失敗と初回レコード作成競合でも5回でロックする", async (t) => {
  await reset();
  const start = performance.now();
  const urls = await Promise.all(Array.from({ length: 12 }, () => browser().login(email, "wrong")));
  assert.ok(urls.every((url) => code(url) === "invalid_credentials"));
  const row = await limit();
  assert.equal(row.failed_attempts, 5);
  assert.ok(row.locked_until);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM login_attempt_limits')).rows[0].n, 1);
  t.diagnostic(`12 parallel requests: ${Math.round(performance.now() - start)} ms`);
});

test("正しいパスワードと失敗の並列要求でも、ロック成立後は成功させない", async () => {
  await reset();
  for (let i = 0; i < 4; i++) await browser().login(email, "wrong");
  const urls = await Promise.all([browser().login(email, "wrong"), browser().login()]);
  assert.ok(urls.every((url) => [null, "invalid_credentials"].includes(code(url))));
  const row = await limit();
  if (row.locked_until) assert.ok(urls.every((url) => code(url) === "invalid_credentials"));
  else assert.ok(row.failed_attempts <= 1);
});

test("行ロック・初回INSERTの競合待機は2秒で打ち切り、失敗回数を変更しない", async () => {
  for (const existing of [true, false]) {
    await reset();
    const url = new URL(process.env.DATABASE_URL);
    url.pathname = `/${databaseName}`;
    const connection = new Client({ connectionString: url.toString() });
    await connection.connect();
    try {
      await verifyTestConnection(connection);
      if (existing) await db.query('INSERT INTO login_attempt_limits (email_hmac, updated_at) VALUES ($1, clock_timestamp())', [hmac(email)]);
      await connection.query('BEGIN');
      if (existing) await connection.query('SELECT * FROM login_attempt_limits WHERE email_hmac = $1 FOR UPDATE', [hmac(email)]);
      else await connection.query('INSERT INTO login_attempt_limits (email_hmac, updated_at) VALUES ($1, clock_timestamp())', [hmac(email)]);
      const start = performance.now();
      const client = browser();
      assert.equal(code(await client.login()), "system_error");
      assert.ok(performance.now() - start < 7000);
      assert.equal(client.cookies.has("authjs.session-token"), false);
    } finally { await connection.query('ROLLBACK'); await connection.end(); }
    const row = await limit();
    assert.equal(row?.failed_attempts ?? 0, 0);
  }
});

test("DB接続障害時は正しいパスワードでもJWTを発行しない", async () => {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = `/${databaseName}_missing`;
  const brokenApp = await startApp(url.toString());
  const client = browser(brokenApp.url);
  assert.equal(code(await client.login()), "system_error");
  assert.equal(client.cookies.has("authjs.session-token"), false);
  assert.deepEqual(await (await client.request("/api/auth/session")).json(), null);
});

test("署名が正しくても有効なユーザーIDのないJWTからセッションを作らない", async () => {
  for (const sub of [undefined, "", "0", "-1", "not-an-id"]) {
    const client = browser();
    const salt = "authjs.session-token";
    client.cookies.set(salt, await encode({ token: { sub }, secret: authSecret, salt }));
    assert.deepEqual(await (await client.request("/api/auth/session")).json(), null);
  }
});
