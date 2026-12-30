import { createContext, useContext, useSyncExternalStore } from "react";

// 承認待ちの詳細の印の置き場。答えの欄は、回答が済むと外れて値を失う。欄の外にも残すよう、枠が 1 つ持つ。
// 文を入れるたびに枠を描き直さないよう、React の状態でなく、読む所だけが購読する置き場にする

/** 1 つの答えの欄の印。answeredHere は、今の texts になってから、この端末の回答が確定したか */
type AnswerMark = { texts: readonly string[]; answeredHere: boolean };
/** 詳細 1 つの印。settledAtOpen は、開いたときに回答が済んでいたか（まだ分からなければ null）。answers の鍵は、依頼か問いの ID */
type DetailMark = { settledAtOpen: boolean | null; answers: ReadonlyMap<string, AnswerMark> };

/** 鍵は、承認待ちの一覧の行の鍵（bell-items.ts） */
export type DetailMarks = {
  of(key: string): DetailMark;
  subscribe(changed: () => void): () => void;
  /** 詳細を開いた。閉じるまでの 2 回目からは変えない */
  opened(key: string, settled: boolean): void;
  /** 答えの欄の、今の文。空の文は数えない */
  wrote(key: string, answerId: string, texts: readonly string[]): void;
  /** この端末の回答が確定した */
  answered(key: string, answerId: string): void;
  /** 詳細を閉じた */
  drop(key: string): void;
};

const NO_MARK: DetailMark = { settledAtOpen: null, answers: new Map() };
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
const NO_DETAIL_MARKS: DetailMarks = { of: () => NO_MARK, subscribe: () => () => {}, opened: () => {}, wrote: () => {}, answered: () => {}, drop: () => {} };

export const DetailMarksContext = createContext<DetailMarks>(NO_DETAIL_MARKS);

/** 詳細 1 つの、今の印 */
export function useDetailMark(key: string): DetailMark {
  const marks = useContext(DetailMarksContext);
  return useSyncExternalStore(marks.subscribe, () => marks.of(key));
}
