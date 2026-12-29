import { createContext, type ReactNode, useSyncExternalStore } from "react";
import type { I18n } from "../i18n/context.ts";
import { formatDateTime } from "../i18n/format.ts";
import type { MessageKey } from "../i18n/translate.ts";

// システムメッセージ（nd-factory がトーストで出すメッセージ。docs/nd-factory/detail/system-messages.md の「システムメッセージとトースト」）を出す口。
// 出すものはどれもここの sync を通し、描くのは toast-stack.tsx だけにする

/**
 * 出し方。action は対処が要るもので、閉じるか直るまで残る。notice は対処が要らないもので、数秒で消える。
 * progress は進んでいるもので、終わるまで 1 つのトーストの文を書き替え、結果に替わる
 */
export type MessageStyle = "action" | "notice" | "progress";

/** 言語に依らない 1 行。values の at は時刻（ISO 8601）で、描く側が利用者の言語と時刻帯の形にする */
export type MessageLine = { key: MessageKey; values?: Readonly<Record<string, string | number>> };

/** 1 行を、利用者の言語と時刻帯の文にする */
export const lineText = ({ key, values }: MessageLine, { t, locale, timeZone }: Pick<I18n, "t" | "locale" | "timeZone">): string =>
  t(key, { ...values, ...(values?.["at"] === undefined ? {} : { at: formatDateTime(String(values["at"]), { locale, timeZone }) }) });

/** 一覧から消えた承認待ちの依頼。ID から題を引けないので、題も持つ。描く側は、project_id のプロジェクトがもう見えなければ題を出さない */
export type SettledRequestTarget = { approval_id: string; project_id: string; title: string };

/** どの PC・セッション・依頼のことか。名前は、描くときに ID から引く */
export type MessageTarget = { machine_id: string; session_id?: string } | { approval_id: string } | SettledRequestTarget;

/**
 * システムメッセージの履歴（system-message-history.ts）として端末に残す中身。残すのはここに書いたものだけである。
 * セッションの名前は依頼の文から付くことがあるので、値に入れず targets で指す。会話の本文とシークレットも入れない
 */
export type MessageRecord = {
  /** 題が PC かセッションの名前なら渡さない */
  title?: MessageLine;
  lines: readonly MessageLine[];
  targets: readonly MessageTarget[];
};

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
  /** 履歴に残す中身。title と text は今の言語の文で名前も含むので、履歴には残さない */
  record: MessageRecord;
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
  /** 今届いているものの全部。閉じて出していないものも入り、履歴が手順とボタンをここから引く */
  known: () => readonly SystemMessage[];
};

/** 1 回の sync で分かったこと。履歴が受け取る */
export type SyncedMessages = {
  scopes: readonly string[];
  /** まだ直っていないものの ID。出していないもの（閉じたもの・quiet）も入る */
  alive: ReadonlySet<string>;
  /** 出しているもの。isNew は、この sync で出し始めた出来事か */
  shown: readonly { message: SystemMessage; isNew: boolean }[];
};

export function createSystemMessages(storage: () => Pick<Storage, "getItem" | "setItem"> = () => window.localStorage, onSynced: (synced: SyncedMessages) => void = () => {}): SystemMessages {
  let current: readonly SystemMessage[] = [];
  let known: readonly SystemMessage[] = [];
  // 端末に書けないときは、開いている間だけ覚える
  let done: Done = {};
  const listeners = new Set<() => void>();
  const show = (next: readonly SystemMessage[], nextKnown = known) => {
    if (next.length === 0 && current.length === 0 && nextKnown.length === 0 && known.length === 0) return;
    current = next;
    known = nextKnown;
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
      const shown = fresh.map((message) => ({ message, isNew: !wasShown(message) }));
      // 出ているものの順を変えず、新しいものを後ろに足す
      const kept = current.flatMap((one) => (scopes.includes(one.scope) ? fresh.filter((message) => messageId(message) === messageId(one)) : [one]));
      show([...kept, ...fresh.filter((message) => !kept.includes(message))], [...known.filter((one) => !scopes.includes(one.scope)), ...messages]);
      onSynced({ scopes, alive: ids, shown });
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
    known: () => known,
  };
}

/** ログインの間に 1 つだけ置く */
export const SystemMessagesContext = createContext<SystemMessages>(createSystemMessages());

export const useSystemMessages = (store: SystemMessages): readonly SystemMessage[] => useSyncExternalStore(store.subscribe, store.snapshot);

export const useKnownMessages = (store: SystemMessages): readonly SystemMessage[] => useSyncExternalStore(store.subscribe, store.known);
