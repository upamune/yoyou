/** 招待の一覧から引く（メールアドレスは小文字で比べる。API も小文字に正規化して置く）。 */
import type { Invitation, Role } from "./api/schema.ts";

/** その宛先・パスのいまのロール（招待が無ければ null）。元に戻すときに戻す先として使う。 */
export const roleOf = (
  invitations: readonly Invitation[] | null,
  email: string,
  path: string | null
): Role | null => {
  const normalized = email.trim().toLowerCase();

  return (
    invitations?.find(
      (invite) => invite.email === normalized && invite.path === path
    )?.role ?? null
  );
};
