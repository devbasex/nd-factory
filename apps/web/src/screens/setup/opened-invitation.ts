import { z } from "zod";

// 招待リンクを開いて、まだ参加していない招待。セットアップとトップの始まりの選択に、そのチームに参加する道を出すために、この端末に 1 件だけ覚える。
// 同じ端末のほかの利用者にチームがあることを伝えないよう、開いた利用者の ID と合うときだけ返す

const KEY = "nd-opened-invitation";

const opened = z.object({ userId: z.string(), teamId: z.string(), invitationId: z.string() });
export type OpenedInvitation = z.infer<typeof opened>;

/** その利用者が開いた招待。覚えていないか、読めなければ null */
export function openedInvitation(userId: string | undefined): OpenedInvitation | null {
  try {
    const found = opened.safeParse(JSON.parse(window.localStorage.getItem(KEY) ?? "null")).data;
    return found !== undefined && found.userId === userId ? found : null;
  } catch {
    return null;
  }
}

/** 招待リンクを開いたことを覚える */
export function rememberInvitation(invitation: OpenedInvitation): void {
  try {
    window.localStorage.setItem(KEY, JSON.stringify(invitation));
  } catch {
    // 書けない端末では道を出せないが、招待リンクをもう一度開けば参加できる
  }
}

/** 参加したか、もう使えない招待を忘れる */
export function forgetInvitation(): void {
  try {
    window.localStorage.removeItem(KEY);
  } catch {
    // 読み書きできない端末では、覚えてもいない
  }
}
