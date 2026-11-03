import "server-only";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { parseUserId } from "./login-policy";

// 認可の入口。後続のデータ取得では、このIDを条件に含めて所有者を制限する。
export async function getCurrentUser() {
  const session = await auth();
  const id = parseUserId(session?.user?.id);
  if (id === null) return null;
  return prisma.user.findFirst({
    where: { id, deletedAt: null },
    select: { id: true, name: true, email: true },
  });
}
