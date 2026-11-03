import "server-only";
import NextAuth, { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { authenticateCredentials } from "@/features/auth/authenticate";
import { parseUserId, SESSION_MAX_AGE } from "@/features/auth/login-policy";

export const LOGIN_ERROR_MESSAGE = "メールアドレスまたはパスワードが正しくありません。";
export const LOGIN_SYSTEM_ERROR_MESSAGE = "ログイン処理に失敗しました。時間をおいて再度お試しください。";

class InvalidCredentials extends CredentialsSignin {
  code = "invalid_credentials";
}

class LoginSystemError extends CredentialsSignin {
  code = "system_error";
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  session: { strategy: "jwt", maxAge: SESSION_MAX_AGE },
  jwt: { maxAge: SESSION_MAX_AGE },
  providers: [Credentials({
    credentials: { email: { type: "email" }, password: { type: "password" } },
    async authorize(credentials) {
      const result = await authenticateCredentials(credentials);
      if (result.status === "system-error") throw new LoginSystemError(LOGIN_SYSTEM_ERROR_MESSAGE);
      if (result.status === "rejected") throw new InvalidCredentials(LOGIN_ERROR_MESSAGE);
      return result.user;
    },
  })],
  callbacks: {
    async jwt({ token, user }) {
      const id = user?.id ?? token.sub;
      if (parseUserId(id) === null) throw new Error("Invalid authenticated user");
      // 任意のUserフィールドをコピーせず、JWTに含める情報を限定する。
      return { sub: id, name: user ? user.name : token.name, email: user ? user.email : token.email };
    },
    async session({ session, token }) {
      if (parseUserId(token.sub) === null) throw new Error("Invalid authenticated user");
      session.user.id = String(parseUserId(token.sub));
      session.user.name = token.name;
      session.user.email = token.email ?? "";
      return session;
    },
  },
  logger: {
    // Auth.jsへ渡される元例外には接続情報等が含まれ得るため、そのまま出力しない。
    error() { console.error("[auth] 認証処理でエラーが発生しました。"); },
    warn() { console.warn("[auth] 認証設定を確認してください。"); },
  },
});
