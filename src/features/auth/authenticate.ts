import "server-only";
import { createHmac } from "node:crypto";
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/generated/prisma/client";
import { isLocked, recordFailure, type LoginLimit } from "./login-policy";
import { getDummyHash, verifyPassword } from "./password";

type AuthenticatedUser = { id: string; name: string | null; email: string };
type AuthenticationResult =
  | { status: "authenticated"; user: AuthenticatedUser }
  | { status: "rejected" }
  | { status: "system-error" };

async function databaseNow(tx: Prisma.TransactionClient): Promise<Date> {
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row.now;
}

export async function authenticateCredentials(
  credentials: Partial<Record<"email" | "password", unknown>>,
): Promise<AuthenticationResult> {
  if (typeof credentials.email !== "string" || typeof credentials.password !== "string") {
    return { status: "rejected" };
  }
  const email = credentials.email.trim().toLowerCase();
  const password = credentials.password;
  // パスワードは正規化・切り詰めをしない。異常に大きい入力は照合前に拒否する。
  if (!email || email.length > 254 || !password || Buffer.byteLength(password) > 1024) {
    return { status: "rejected" };
  }

  try {
    const secret = process.env.AUTH_LOGIN_HMAC_SECRET;
    if (!secret || Buffer.byteLength(secret) < 32) throw new Error("Missing login limit secret");
    const emailHmac = createHmac("sha256", secret).update(email).digest("hex");
    // 初回のダミーハッシュ生成でDB接続・行ロックを保持しない。
    const dummy = await getDummyHash();

    return await prisma.$transaction(async (tx): Promise<AuthenticationResult> => {
      // 初回INSERTの競合待機にも適用する。失敗時は全体をロールバックする。
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '3s'`;
      await tx.$executeRaw`SET LOCAL idle_in_transaction_session_timeout = '8s'`;
      // @updatedAtはPrisma側の機能のため、直接SQLでは明示する。
      await tx.$executeRaw`
        INSERT INTO login_attempt_limits (email_hmac, updated_at)
        VALUES (${emailHmac}, clock_timestamp())
        ON CONFLICT (email_hmac) DO NOTHING
      `;
      const [limit] = await tx.$queryRaw<(LoginLimit & { id: number })[]>`
        SELECT id, failed_attempts AS "failedAttempts", window_started_at AS "windowStartedAt",
               locked_until AS "lockedUntil"
        FROM login_attempt_limits WHERE email_hmac = ${emailHmac} FOR UPDATE
      `;
      if (!limit) throw new Error("Missing login limit");
      const now = await databaseNow(tx);
      if (isLocked(limit, now)) return { status: "rejected" };

      const user = await tx.user.findUnique({
        where: { email },
        select: { id: true, name: true, email: true, passwordHash: true, deletedAt: true },
      });
      const matches = await verifyPassword(user?.passwordHash ?? dummy, password);
      const finishedAt = await databaseNow(tx);
      if (user && user.deletedAt === null && user.passwordHash !== null && matches) {
        await tx.loginAttemptLimit.update({
          where: { id: limit.id },
          data: { failedAttempts: 0, windowStartedAt: finishedAt, lockedUntil: null },
        });
        return { status: "authenticated", user: { id: String(user.id), name: user.name, email: user.email } };
      }

      await tx.loginAttemptLimit.update({
        where: { id: limit.id }, data: recordFailure(limit, finishedAt),
      });
      // 認証失敗は例外にせず、失敗回数をコミットしてからauthorizeへ返す。
      return { status: "rejected" };
    }, { maxWait: 2000, timeout: 10000 });
  } catch {
    // DB・Argon2・設定の障害は認証失敗と区別し、機密を含む例外は外へ渡さない。
    return { status: "system-error" };
  }
}
