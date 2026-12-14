import { z } from "zod";

// nd-factory が使う `ndf run` の形。打つコマンドの引数と、結果 JSON のうち読む項目（docs/nd-factory/detail/runner.md）。
// nd ランタイムがこれで打って読み、照合（`npm run ndf-contract`）が同じものを NDF の契約のスキーマと照らす

/** 画面からの指示で打つもの。どれも、登録したリポジトリの元のクローンの根で打つ */
export type NdfRunCommand =
  | { kind: "start"; issues: readonly number[]; concurrency: number | null }
  | { kind: "approve"; issue: number }
  | { kind: "reject"; issue: number; reason: string }
  | { kind: "stop"; issues: readonly number[] };

/** 打つ引数の配列。理由は人が書く文なので、`--approve` などで始まっても別の引数にならないよう、`--reject=` と 1 つの要素にする */
export function ndfRunArgs(command: NdfRunCommand): string[] {
  const run = ["--output-format=json", "run"];
  switch (command.kind) {
    case "start":
      return [...run, ...command.issues.map(String), "--detach", ...(command.concurrency === null ? [] : ["--concurrency", String(command.concurrency)])];
    case "approve":
      return [...run, String(command.issue), "--approve", "--detach"];
    case "reject":
      return [...run, String(command.issue), `--reject=${command.reason}`, "--detach"];
    case "stop":
      return [...run, "--stop", ...command.issues.map(String)];
  }
}

/** 進みを読む引数 */
export const NDF_STATUS_ARGS = ["run", "--status"] as const;

/** `--status` の結果 JSON の外側。`items` は 1 件ずつ読み、形の違うものだけを外す */
export const ndfStatusOutput = z.looseObject({ metrics: z.looseObject({ status_version: z.unknown().refine((value) => value !== undefined) }), items: z.array(z.unknown()) });

/** レーンの課題の進み。`result` は訳さずに送り、訳は API が行うので、知らない値も通す */
export const ndfStatusItem = z.looseObject({
  name: z.string().regex(/^#\d+$/),
  result: z.string(),
  step: z.string().nullable(),
  reason: z.string().nullable(),
  pr: z.int().nullable(),
  usd: z.number(),
  updated_at: z.iso.datetime({ offset: true }),
  unmet: z.array(z.string()).nullish(),
  approval: z.unknown().optional(),
});

/** 課題の状態に訳す `--status` の `result`（runner.md の「結果の訳し方」） */
export const NDF_STATUS_RESULTS = ["running", "waiting", "stopped", "stopped_by_user", "lost", "done", "partial"] as const;
/** `--stop` だけが返す `result`。止まったかは `--status` を読み直して決めるので、訳さない */
export const NDF_STOP_RESULTS = ["requested", "not_running", "refused"] as const;

/** リリースの確認（`ndf queue` がバージョンを出すかを人に聞いているもの）を読む引数。答えは、人の要望として次の判断へ渡す */
export const NDF_QUEUE_STATUS_ARGS = ["queue", "--status"] as const;
export const ndfQueueAskArgs = (text: string): string[] => ["--output-format=json", "queue", `--ask=${text}`];
/** `ndf queue --status` のうち、リリースの確認の項目 */
export const ndfQueueRelease = z.looseObject({ kind: z.literal("release"), result: z.literal("asking"), repo: z.string().nullish() });

// `ndf ask`（NDF の判断の材料を持つ質問）。回答を待つ質問を読み、回答を渡す。形は NDF の contracts/schemas/ask.schema.json の question
export const NDF_ASK_LIST_ARGS = ["--output-format=json", "ask", "list"] as const;
export function ndfAskAnswerArgs(answer: { readonly question_id: string; readonly option: string | null; readonly note: string | null; readonly by: string }): string[] {
  return ["--output-format=json", "ask", "answer", answer.question_id, ...(answer.option === null ? [] : [`--option=${answer.option}`]), ...(answer.note === null ? [] : [`--note=${answer.note}`]), `--by=${answer.by}`];
}
