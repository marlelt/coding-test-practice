import assert from "node:assert/strict";
import { test } from "node:test";
import { isLocked, recordFailure, parseUserId, LOGIN_WINDOW_MS } from "../../src/features/auth/login-policy.ts";

const start = new Date("2026-01-01T00:00:00.000Z");
const at = (ms) => new Date(start.getTime() + ms);

test("5回目の失敗から15分間ロックし、解除時刻ちょうどで解除する", () => {
  let limit = { failedAttempts: 0, windowStartedAt: start, lockedUntil: null };
  for (let i = 1; i <= 5; i++) limit = recordFailure(limit, at(i * 1000));
  assert.equal(limit.failedAttempts, 5);
  assert.equal(limit.lockedUntil.getTime(), at(5000 + LOGIN_WINDOW_MS).getTime());
  assert.equal(isLocked(limit, at(4999 + LOGIN_WINDOW_MS)), true);
  assert.equal(isLocked(limit, at(5000 + LOGIN_WINDOW_MS)), false);
  const next = recordFailure(limit, at(5000 + LOGIN_WINDOW_MS));
  assert.equal(next.failedAttempts, 1);
  assert.equal(next.lockedUntil, null);
  assert.deepEqual(next.windowStartedAt, at(5000 + LOGIN_WINDOW_MS));
});

test("集計開始から15分未満は継続、15分ちょうどから新しい期間になる", () => {
  const limit = { failedAttempts: 3, windowStartedAt: start, lockedUntil: null };
  assert.equal(recordFailure(limit, at(LOGIN_WINDOW_MS - 1)).failedAttempts, 4);
  const next = recordFailure(limit, at(LOGIN_WINDOW_MS));
  assert.equal(next.failedAttempts, 1);
  assert.deepEqual(next.windowStartedAt, at(LOGIN_WINDOW_MS));
});

test("ロックの解除判定は集計期間の経過に優先する", () => {
  const limit = { failedAttempts: 5, windowStartedAt: start, lockedUntil: at(2 * LOGIN_WINDOW_MS) };
  assert.equal(isLocked(limit, at(LOGIN_WINDOW_MS)), true);
});

test("セッションのIDは正のPostgreSQL整数IDとして検証する", () => {
  for (const invalid of [undefined, null, "", "0", "-1", "1.1", "1e2", "01", " 1", "NaN", "2147483648", 1, {}]) {
    assert.equal(parseUserId(invalid), null);
  }
  assert.equal(parseUserId("1"), 1);
  assert.equal(parseUserId("2147483647"), 2147483647);
});
