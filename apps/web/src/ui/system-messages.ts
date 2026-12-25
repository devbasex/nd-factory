import { createContext, type ReactNode, useSyncExternalStore } from "react";

// システムメッセージ（nd-factory がトーストで出すメッセージ。docs/nd-factory/detail/web-ui.md の「システムメッセージとトースト」）を出す口。
// 出すものはどれもここの sync を通し、描くのは toast-stack.tsx だけにする

/**
 * 出し方。action は対処が要るもので、閉じるか直るまで残る。notice は対処が要らないもので、数秒で消える。
 * progress は進んでいるもので、終わるまで 1 つのトーストの文を書き替え、結果に替わる
 */
export type MessageStyle = "action" | "notice" | "progress";

export type SystemMessage = {
  /** 出どころ（PC の ID など）。sync が、直ったものを出どころごとに見分ける */
  scope: string;
  /** 出どころの中の種類。同じ出どころの同じ種類は 1 つだけ出す */
  kind: string;
  /** 1 回の出来事の印。閉じたトーストは、印が変わるか、一度直るまで出さない */
  mark: string;
  style: MessageStyle;
  title: string;
  /** 題だけで足りるなら渡さない */
  text?: string;
  /** 手順へのリンク・ボタン・進み具合。無ければ文だけを出す */
  detail?: ReactNode;
  /** 期限のある問いとその結果。どの出し方のものより先に出す */
  first?: boolean;
  /** ほかの所が同じことを言っている間は真。出さないが、直ったとはみなさない */
  quiet?: boolean;
  /** ほかの出どころの同じ出来事とまとめて出すメッセージの ID。まとめを出し終えたら、これも単独では出さない */
  group?: string;
};

export const messageId = ({ scope, kind }: Pick<SystemMessage, "scope" | "kind">): string => `${scope}/${kind}`;

/** 出し終えたもの（閉じた・数秒で消えた）の印。ID と印だけで秘密を含まないので localStorage に置き、読み込み直しても出し直さない */
const DONE_KEY = "nd-system-messages-done";
type Done = Readonly<Record<string, string>>;

function readDone(storage: () => Pick<Storage, "getItem">): Done | null {
  try {
    const value: unknown = JSON.parse(storage().getItem(DONE_KEY) ?? "{}");
    return typeof value === "object" && value !== null ? (value as Done) : {};
  } catch {
    return null;
  }
}

export type SystemMessages = {
  /** scopes の今のメッセージの全部を渡す。前に渡して今は無いものは、直ったものとして消す */
  sync: (scopes: readonly string[], messages: readonly SystemMessage[]) => void;
  /** 閉じる */
  close: (id: string) => void;
  /** 数秒で消えるものを見せた。読み込み直しても、同じ出来事を 2 度出さない */
  shown: (id: string) => void;
  subscribe: (listener: () => void) => () => void;
  snapshot: () => readonly SystemMessage[];
};

export function createSystemMessages(storage: () => Pick<Storage, "getItem" | "setItem"> = () => window.localStorage): SystemMessages {
  let current: readonly SystemMessage[] = [];
  // 端末に書けないときは、開いている間だけ覚える
  let done: Done = {};
  const listeners = new Set<() => void>();
  const show = (next: readonly SystemMessage[]) => {
    if (next.length === 0 && current.length === 0) return;
    current = next;
    for (const listener of listeners) listener();
  };
  // ほかのタブで閉じたものも出さないよう、使うたびに読む
  const load = () => (done = readDone(storage) ?? done);
  const save = (next: Done) => {
    done = next;
    try {
      storage().setItem(DONE_KEY, JSON.stringify(next));
    } catch {
      // 書けなければ、開いている間だけ覚える
    }
  };
  const finish = (id: string) => {
    const message = current.find((one) => messageId(one) === id);
    if (message !== undefined) save({ ...load(), [id]: message.mark });
  };
  return {
    sync(scopes, messages) {
      const marks = load();
      const ids = new Set(messages.map(messageId));
      const settled = Object.keys(marks).filter((id) => scopes.some((scope) => id.startsWith(`${scope}/`)) && !ids.has(id));
      if (settled.length > 0) save(Object.fromEntries(Object.entries(marks).filter(([id]) => !settled.includes(id))));
      const wasShown = (message: SystemMessage) => current.some((one) => messageId(one) === messageId(message) && one.mark === message.mark);
      const groupDone = ({ group }: SystemMessage) => group !== undefined && marks[group] !== undefined;
      const fresh = messages.filter((message) => message.quiet !== true && !groupDone(message) && (wasShown(message) || marks[messageId(message)] !== message.mark));
      // 出ているものの順を変えず、新しいものを後ろに足す
      const kept = current.flatMap((one) => (scopes.includes(one.scope) ? fresh.filter((message) => messageId(message) === messageId(one)) : [one]));
      show([...kept, ...fresh.filter((message) => !kept.includes(message))]);
    },
    close(id) {
      finish(id);
      show(current.filter((one) => messageId(one) !== id));
    },
    shown: finish,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => current,
  };
}

/** ログインの間に 1 つだけ置く */
export const SystemMessagesContext = createContext<SystemMessages>(createSystemMessages());

export const useSystemMessages = (store: SystemMessages): readonly SystemMessage[] => useSyncExternalStore(store.subscribe, store.snapshot);
