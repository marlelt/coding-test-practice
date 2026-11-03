import "server-only";
import { randomBytes } from "node:crypto";
import { argon2id, hash, verify } from "argon2";

const options = { type: argon2id, memoryCost: 65536, timeCost: 3, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return hash(password, options);
}

// 未登録・パスワード未設定でも同じArgon2id照合を行い、処理時間の差を抑える。
// ランダム値はユーザーのパスワードとは無関係。プロセス内で一度だけ生成する。
let dummyHash: Promise<string> | undefined;
export function getDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomBytes(32).toString("hex")).catch(() => {
    dummyHash = undefined;
    throw new Error("Password initialization failed");
  });
  return dummyHash;
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  if (!passwordHash.startsWith("$argon2id$")) {
    throw new Error("Unsupported password hash");
  }
  return verify(passwordHash, password);
}
