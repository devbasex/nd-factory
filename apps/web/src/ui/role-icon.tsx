import type { ReactNode } from "react";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";

// 役のアイコン（docs/nd-factory/detail/web-ui.md の「役のアイコン」）。どの役の AI の発言かを、役の道具の絵で示す

type Role = { nameKey: MessageKey; art: ReactNode };

// 役・名前・絵の対応はここだけに置く。レフェリーとスーパーバイザーは 1 つを共用し、分けるときは 1 行足す
export const ROLES = {
  // 指揮棒
  organizer: {
    nameKey: "role.organizer",
    art: (
      <>
        <path fill="currentColor" stroke="none" d="M11.6 12.4c1 3.9-1.7 8.9-5.8 9.1-2 .1-3.4-1.3-3.3-3.3.2-4.1 5.2-6.8 9.1-5.8z" />
        <path d="M10.5 13.5 20.5 3.5M15.5 19.5c2.8-.6 4.6-2.4 5.2-5.2" />
      </>
    ),
  },
  // 蝶ネクタイ
  butler: {
    nameKey: "role.butler",
    art: (
      <>
        <path fill="currentColor" d="M9 10.5 3 6.5v11l6-4zM15 10.5l6-4v11l-6-4z" />
        <rect x="9.8" y="9.3" width="4.4" height="5.4" rx="1.2" fill="currentColor" stroke="none" />
      </>
    ),
  },
  // 笛
  referee: {
    nameKey: "role.referee",
    art: (
      <>
        <path
          fill="currentColor"
          stroke="none"
          fillRule="evenodd"
          d="M8.5 8.5H21.5a.8.8 0 0 1 .8.8v3a.8.8 0 0 1-.8.8H14.5A6.2 6.2 0 1 1 8.5 8.5zM8.5 12.2a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z"
        />
        <path d="M13 5.2V2.5M8.8 5.2 7.3 3M17.2 5.2 18.7 3" />
      </>
    ),
  },
  // ヘルメット
  worker: {
    nameKey: "role.worker",
    art: (
      <>
        <path fill="currentColor" stroke="none" d="M10 4.5h4v11h-4zM8.4 5.9v9.6H3.2a9 9 0 0 1 5.2-9.6zM15.6 5.9v9.6h5.2a9 9 0 0 0-5.2-9.6z" />
        <path d="M2.5 18.5h19" />
      </>
    ),
  },
} as const satisfies Record<string, Role>;

export type AiRole = keyof typeof ROLES;

/** API の値から決めた役。値が無いか、フロントの知らない値なら、推測せず null（アイコンを出さない） */
export const roleOf = (value: string | null | undefined): AiRole | null => (value != null && Object.hasOwn(ROLES, value) ? (value as AiRole) : null);

/** named は、隣に役の名前の文があること。読み上げは文だけにし、アイコンの名前を重ねない。マウスを載せたときの説明はどちらでも出す */
export function RoleIcon({ role, named = false }: { role: AiRole; named?: boolean }) {
  const { t } = useI18n();
  const { nameKey, art } = ROLES[role];
  const name = t(nameKey);
  return (
    <span className="nd-role-icon" data-ai-role={role} title={name} {...(named ? { "aria-hidden": true } : { role: "img", "aria-label": name })}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        {art}
      </svg>
    </span>
  );
}
