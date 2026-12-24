// 会話の入力欄と問いへの回答の欄の書きかけ（#1040）。別のパネルやページへ移って部品が外れても、戻ったときに同じ文を出す。
// このタブの sessionStorage にだけ置く（タブを閉じれば消え、ほかのタブと端末には残らない）。
// 置いた人（利用者の ID）と一緒に置き、持ち主が替わったタブでは読まずに消す。サインアウトも消す

/** @internal */
export const KEPT_DRAFT_KEY = "nd.drafts";

type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Stored = { owner: string; drafts: Record<string, unknown> };

/** 1 つの会話の書きかけの置き場。name は欄の名前（"message"・問いの ID など） */
export type KeptDrafts = {
  read(name: string): unknown;
  /** null を渡すと消す */
  write(name: string, value: unknown): void;
};

/** 持ち主が分からないときの置き場。何も残さない */
export const NO_KEPT_DRAFTS: KeptDrafts = { read: () => null, write: () => {} };

function readStored(storage: DraftStorage): Stored | null {
  try {
    const value = JSON.parse(storage.getItem(KEPT_DRAFT_KEY) ?? "null") as Partial<Stored> | null;
    return typeof value?.owner === "string" && typeof value.drafts === "object" && value.drafts !== null ? (value as Stored) : null;
  } catch {
    return null;
  }
}

/** このタブの書きかけを消す。サインアウトが呼ぶ */
export function forgetKeptDrafts(storage: Pick<Storage, "removeItem">): void {
  storage.removeItem(KEPT_DRAFT_KEY);
}

/** 書きかけを分ける、会話の鍵 */
export const conversationKey = (ids: { machine_id: string; container_id: string; session_id: string }): string => `${ids.machine_id}/${ids.container_id}/${ids.session_id}`;

const keyOf = (conversation: string, name: string) => `${conversation}\u0000${name}`;

/** owner の、conversation（会話の鍵）の書きかけが、どれかの欄に残っているか */
export function hasKeptDraft(storage: DraftStorage, owner: string | null, conversation: string): boolean {
  const stored = readStored(storage);
  return stored !== null && stored.owner === owner && Object.keys(stored.drafts).some((key) => key.startsWith(keyOf(conversation, "")));
}

/** owner の、conversation（会話の鍵）の書きかけの置き場。owner が null なら何も残さない */
export function keptDrafts(storage: DraftStorage, owner: string | null, conversation: string): KeptDrafts {
  if (owner === null || owner === "") return NO_KEPT_DRAFTS;
  // 前の持ち主の書きかけは、読まずに消す
  const mine = (): Stored => {
    const stored = readStored(storage);
    if (stored !== null && stored.owner === owner) return stored;
    if (stored !== null) forgetKeptDrafts(storage);
    return { owner, drafts: {} };
  };
  return {
    read: (name) => mine().drafts[keyOf(conversation, name)] ?? null,
    write(name, value) {
      const stored = mine();
      const drafts = { ...stored.drafts };
      if (value === null) delete drafts[keyOf(conversation, name)];
      else drafts[keyOf(conversation, name)] = value;
      try {
        if (Object.keys(drafts).length === 0) forgetKeptDrafts(storage);
        else storage.setItem(KEPT_DRAFT_KEY, JSON.stringify({ owner, drafts } satisfies Stored));
      } catch {
        // 置けなければ、開いている欄にだけ残す
      }
    },
  };
}
