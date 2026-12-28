import type { LocalRole } from "@nd-factory/contracts/rows/local";
import { useI18n } from "../../i18n/context.ts";
import type { DisplayUnit } from "../../transcript/types.ts";
import { type AiRole, RoleIcon, ROLES } from "../../ui/role-icon.tsx";

// 会話の、AI の発言のまとまりの頭に出す 1 行（docs/nd-factory/detail/local-conversation.md の「ページの置き方」）

const ROLE_OF_SESSION: Readonly<Record<LocalRole, AiRole>> = { organizer: "organizer", conductor: "worker", butler: "butler" };

/** 会話の行の role から決めた役。フロントの知らない値なら推測せず null（API は別に反映されるので、知らない値も届く） */
export const speakerOf = (role: string): AiRole | null => (Object.hasOwn(ROLE_OF_SESSION, role) ? ROLE_OF_SESSION[role as LocalRole] : null);

/**
 * 単位ごとの、AI の発言のまとまりの頭か。まとまりは、人の発言か nd-factory の仕組みが組んだ文の後の、最初の AI の行から始まる。
 * 会話の区切りや裏の作業の行を挟んでも、まとまりは続く
 */
export function turnHeads(units: readonly DisplayUnit[]): readonly boolean[] {
  let open = false;
  return units.map(({ kind }) => {
    if (kind === "human" || kind === "command") open = false;
    if (open || (kind !== "assistant" && kind !== "tool_group" && kind !== "tool_result")) return false;
    open = true;
    return true;
  });
}

/** 本文の横でなく上に置き、本文の幅を減らさない */
export function Speaker({ role }: { role: AiRole }) {
  const { t } = useI18n();
  return (
    <p className="nd-speaker nd-note">
      <RoleIcon role={role} named />
      <span>{t(ROLES[role].nameKey)}</span>
    </p>
  );
}
