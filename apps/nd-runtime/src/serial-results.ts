// ハートビートの応答で届いた指示を裏で 1 つずつ順に処理し、結果を次のハートビートの要求に載せるまで持つ仕組み。
// 答えの受け渡し（approval-answers.ts）と順番待ちの並び順（queue-orders.ts）が使う

export type SerialResults<W, R> = {
  /** 受け取った指示を、裏で 1 つずつ順に処理する。処理の途中のものと、skip が真のものは受けない */
  accept(wanted: readonly W[]): void;
  /** 処理の途中の指示の ID */
  working(): readonly string[];
  /** まだ送っていない結果 */
  results(): readonly R[];
  /** 結果をサーバーが受けた（か、受けないと分かった） */
  sent(results: readonly R[]): void;
  /** 受け取った指示をすべて処理し終えるまで待つ */
  idle(): Promise<void>;
};

export type SerialResultsDeps<W, R> = {
  /** 指示の ID。処理の途中の指示をこれで見分ける */
  idOf: (wanted: W) => string;
  /** 受けない指示か（処理し終えた・結果を送っていない、など） */
  skip: (wanted: W, pending: readonly R[]) => boolean;
  /** 指示を 1 つ処理する。送る結果が無ければ null */
  run: (wanted: W) => Promise<R | null>;
  signal?: AbortSignal | undefined;
  /** 指示を 1 つ処理し終えた */
  onDone: () => void;
  /** 思わぬ失敗（止める合図の後は呼ばない）。指示は処理しなかったものとし、次に受け取ったときに処理し直す */
  onProblem?: () => void;
};

export function createSerialResults<W, R>(deps: SerialResultsDeps<W, R>): SerialResults<W, R> {
  const { signal } = deps;
  const working = new Set<string>();
  let pending: R[] = [];
  let tail: Promise<void> = Promise.resolve();
  return {
    accept: (wanted) => {
      for (const one of wanted) {
        const id = deps.idOf(one);
        if (working.has(id) || deps.skip(one, pending)) continue;
        working.add(id);
        tail = tail
          .then(async () => {
            if (signal?.aborted === true) return;
            const result = await deps.run(one);
            if (result !== null) pending.push(result);
          })
          .catch(() => {
            if (signal?.aborted !== true) deps.onProblem?.();
          })
          .finally(() => {
            working.delete(id);
            deps.onDone();
          });
      }
    },
    working: () => [...working],
    results: () => pending,
    sent: (results) => {
      pending = pending.filter((r) => !results.includes(r));
    },
    idle: () => tail,
  };
}
