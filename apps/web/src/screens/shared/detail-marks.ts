import { createContext, useContext, useEffect, useSyncExternalStore } from "react";
import type { MessageKey } from "../../i18n/translate.ts";
import type { Approval } from "./approval-material.tsx";

// 承認待ちの詳細の印の置き場。答えの欄は、回答が済むと外れて値を失う。欄の外にも残すよう、枠が 1 つ持つ。
// 文を入れるたびに枠を描き直さないよう、React の状態でなく、読む所だけが購読する置き場にする

/** 1 つの答えの欄の印。answeredHere は、今の texts になってから、この端末の回答が確定したか */
type AnswerMark = { texts: readonly string[]; answeredHere: boolean };
/** 詳細 1 つの印。settledAtOpen は、開いたときに回答が済んでいたか（まだ分からなければ null）。answers の鍵は、依頼か問いの ID。
 * title は、詳細に出している題。settled は、読めた、待ちの解けた依頼（待っているか、依頼でなければ null）。
 * note は、この端末で答えたときの知らせの文言 */
export type DetailMark = { settledAtOpen: boolean | null; answers: ReadonlyMap<string, AnswerMark>; title: string | null; settled: Approval | null; note: MessageKey | null };

/** 鍵は、承認待ちの一覧の行の鍵（bell-items.ts） */
export type DetailMarks = {
  of(key: string): DetailMark;
  subscribe(changed: () => void): () => void;
  /** 詳細を開いた。閉じるまでの 2 回目からは変えない */
  opened(key: string, settled: boolean): void;
  /** 詳細に出している題 */
  named(key: string, title: string): void;
  /** 読めた依頼の今の様子。待っていれば null */
  settled(key: string, approval: Approval | null): void;
  /** この端末で答えたか、対処したときの知らせ */
  noted(key: string, note: MessageKey): void;
  /** 答えの欄の、今の文。空の文は数えない */
  wrote(key: string, answerId: string, texts: readonly string[]): void;
  /** この端末の回答が確定した */
  answered(key: string, answerId: string): void;
  /** 詳細を閉じた */
  drop(key: string): void;
};

const NO_MARK: DetailMark = { settledAtOpen: null, answers: new Map(), title: null, settled: null, note: null };
const NO_ANSWER: AnswerMark = { texts: [], answeredHere: false };

export function createDetailMarks(): DetailMarks {
  const marks = new Map<string, DetailMark>();
  const listeners = new Set<() => void>();
  const of = (key: string) => marks.get(key) ?? NO_MARK;
  const notify = () => listeners.forEach((changed) => changed());
  const put = (key: string, mark: DetailMark) => {
    marks.set(key, mark);
    notify();
  };
  const putAnswer = (key: string, answerId: string, answer: AnswerMark) => put(key, { ...of(key), answers: new Map(of(key).answers).set(answerId, answer) });
  return {
    of,
    subscribe(changed) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
    opened(key, settled) {
      if (of(key).settledAtOpen === null) put(key, { ...of(key), settledAtOpen: settled });
    },
    named(key, title) {
      if (of(key).title !== title) put(key, { ...of(key), title });
    },
    settled(key, approval) {
      if (of(key).settled !== approval) put(key, { ...of(key), settled: approval });
    },
    noted(key, note) {
      if (of(key).note !== note) put(key, { ...of(key), note });
    },
    wrote(key, answerId, written) {
      const texts = written.filter((text) => text.trim() !== "");
      const before = of(key).answers.get(answerId);
      // 同じ文の書き直し（欄の付け直し）では、答えた印を消さない
      if (before !== undefined && before.texts.length === texts.length && before.texts.every((text, i) => text === texts[i])) return;
      putAnswer(key, answerId, { texts, answeredHere: false });
    },
    answered(key, answerId) {
      putAnswer(key, answerId, { ...(of(key).answers.get(answerId) ?? NO_ANSWER), answeredHere: true });
    },
    drop(key) {
      if (marks.delete(key)) notify();
    },
  };
}

// 枠の外（答えの欄だけを描く所）では、何も残さない
const NO_DETAIL_MARKS: DetailMarks = { of: () => NO_MARK, subscribe: () => () => {}, opened: () => {}, named: () => {}, settled: () => {}, noted: () => {}, wrote: () => {}, answered: () => {}, drop: () => {} };

export const DetailMarksContext = createContext<DetailMarks>(NO_DETAIL_MARKS);

/** 詳細 1 つの、今の印 */
export function useDetailMark(key: string): DetailMark {
  const marks = useContext(DetailMarksContext);
  return useSyncExternalStore(marks.subscribe, () => marks.of(key));
}

/** 詳細を閉じるか、ほかの詳細へ替えたら、その印を消す。key が null の間は何もしない */
export function useDropMark(key: string | null): void {
  const marks = useContext(DetailMarksContext);
  useEffect(() => (key === null ? undefined : () => marks.drop(key)), [marks, key]);
}
