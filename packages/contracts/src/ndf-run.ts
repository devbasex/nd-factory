import { z } from "zod";
import type { VerifyWord } from "./rows/decisions.ts";

// nd-factory が使う `ndf run` の形。打つコマンドの引数と、結果 JSON のうち読む項目（docs/nd-factory/detail/runner.md）。
// nd ランタイムがこれで打って読み、照合（`npm run ndf-contract`）が同じものを NDF の契約のスキーマと照らす

/** フロントからの答えで打つもの。どれも、セッションのコンテナの中のクローンの根で打つ */
export type NdfRunCommand = { kind: "approve"; issue: number } | { kind: "reject"; issue: number; reason: string };

/** 打つ引数の配列。理由は人が書く文なので、`--approve` などで始まっても別の引数にならないよう、`--reject=` と 1 つの要素にする */
export function ndfRunArgs(command: NdfRunCommand): string[] {
  const run = ["--output-format=json", "run"];
  switch (command.kind) {
    case "approve":
      return [...run, String(command.issue), "--approve", "--detach"];
    case "reject":
      return [...run, String(command.issue), `--reject=${command.reason}`, "--detach"];
  }
}

/** Issue 1 件だけを、計画に入れずに流し始める引数（計画から外したリポジトリの Issue。#2615） */
export const ndfRunOnceArgs = (issue: number): string[] => ["--output-format=json", "run", String(issue), "--detach"];

/** 進みを読む引数 */
export const NDF_STATUS_ARGS = ["run", "--status"] as const;

/** `ndf run --status` の進みの形の版（`metrics.status_version`）のうち、読み方を知っているもの */
export const NDF_RUN_STATUS_VERSIONS: readonly number[] = [1];
/**
 * `ndf supervisor --status` の状態の形の版（`metrics.status_version`）のうち、読み方を知っているもの。`ndf run --status` の版とは別の値で、別々に上がる。
 * 2 は `metrics.verify_slots` をやめただけで、読む項目は 1 と同じ（devbasex/ai-plugins#6624。#1608）
 */
export const NDF_SUPERVISOR_STATUS_VERSIONS: readonly number[] = [1, 2];
/** 読み方を知っている版か。知らない版は、待っている承認が無いと読まずに、読めないとする（runner.md の「結果の訳し方」） */
export const knowsStatusVersion = (versions: readonly number[], value: unknown): boolean => typeof value === "number" && versions.includes(value);
/**
 * セッションのキューの `status_version`（nd ランタイムが `metrics.status_version` を JSON の文字列にして送る。計画が無ければ `none`）が、
 * 承認を読めない版か。真なら、フロントは承認の行が無いと言わず、NDF か nd ランタイムの更新が要ると出す（#1608）
 */
export const supervisorStatusUnreadable = (statusVersion: string): boolean => statusVersion !== "none" && !NDF_SUPERVISOR_STATUS_VERSIONS.some((version) => JSON.stringify(version) === statusVersion);

/** `--status` の結果 JSON の外側。`items` は 1 件ずつ読み、形の違うものだけを外す */
export const ndfStatusOutput = z.looseObject({ metrics: z.looseObject({ status_version: z.unknown().refine((value) => value !== undefined) }), items: z.array(z.unknown()) });

/** Issue ごとの進み。知らない `result` も通し、読む側が決める */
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

/** 読む側が扱いを決めた `--status` の `result`（runner.md の「結果の訳し方」） */
export const NDF_STATUS_RESULTS = ["running", "waiting", "stopped", "stopped_by_user", "lost", "done", "partial", "skipped_closed", "closed_after_stop", "queued"] as const;
/** 途中で止まり、同じ番号の `ndf run` で続きから流せる `result` */
export const NDF_UNFINISHED_RESULTS: ReadonlySet<string> = new Set(["stopped", "stopped_by_user", "lost"]);
/** キューの実行の `repo`（ディレクトリの名前。分からなければ `-`）が、セッションのリポジトリ（owner/name）のものか */
export const isSessionRun = (repo: string, repository: string): boolean => repo === "-" || repo === repository.slice(repository.indexOf("/") + 1);
/** `--stop` だけが返す `result`。止まったかは `--status` を読み直して決めるので、訳さない */
export const NDF_STOP_RESULTS = ["requested", "not_running", "refused"] as const;

/** `ndf supervisor` の名前。新しい順。12.4.0 より前の版は `queue` だけを知り、知らない名前には何もせずに終了コード 2 を返す */
export const NDF_SUPERVISOR_NAMES = ["supervisor", "queue"] as const;
export type NdfSupervisorName = (typeof NDF_SUPERVISOR_NAMES)[number];
/**
 * `ndf run --status` が、まだ始めていない Issue を `queued` で返す版か。返すようになったのは、名前が `supervisor` になったのと同じ 12.4.0 で、
 * `status_version` は上がっていないので、受ける名前で見分ける。名前が分からなければ、返すと言い切れないので偽
 */
export const ndfListsQueuedRuns = (command: NdfSupervisorName | undefined): boolean => command === "supervisor";

/** リリースの確認（`ndf supervisor` がバージョンを出すかを人に聞いているもの）を読む引数。答えは、人の要望として次の判断へ渡す */
export const NDF_SUPERVISOR_STATUS_ARGS = ["supervisor", "--status"] as const;
export const ndfSupervisorAskArgs = (text: string): string[] => ["--output-format=json", "supervisor", `--ask=${text}`];
/**
 * 承認を待つ Issue か版上げの PR（`release`）への答えを、判断の AI を通さずに渡す引数（devbasex/ai-plugins#6399）。`head` は人が読んだ資料の先頭のコミットで、
 * NDF は今の待ちの先頭と違えば受けない。理由は人が書く文なので、`--reason=` と 1 つの要素にする。この口を持たない前の版は、知らない引数として終了コード 2 を返す
 */
export type NdfSupervisorAnswer = { target: number | "release"; head: string } & ({ word: "approved" } | { word: "request_changes"; reason: string });
export const ndfSupervisorAnswerArgs = (answer: NdfSupervisorAnswer): string[] => [
  "--output-format=json",
  "supervisor",
  ...(answer.word === "approved" ? [`--approve=${answer.target}`, `--head=${answer.head}`] : [`--reject=${answer.target}`, `--head=${answer.head}`, `--reason=${answer.reason}`]),
];
/**
 * 順番待ちの Issue の並び順を渡す引数（#1580。口は devbasex/ai-plugins#6624 が作る）。names は、打つ所のリポジトリの順番待ちの項目の名前（`#番号`）を、
 * 先に流すものから並べたもの。NDF はその順で計画を並べ直し、`--status` に返す。受ける版かは `--status` に出ないので、`ndf --version` の版で見分ける。
 * 受けない前の版は、知らない引数として終了コード 2 を返す
 */
export const ndfSupervisorOrderArgs = (names: readonly string[]): string[] => ["--output-format=json", "supervisor", `--order=${names.join(",")}`];
/** `ndf --version` の出力（`ndf 12.4.31` の形）が、版 `min` 以上か。読めなければ偽（受けない側に倒す） */
export function ndfVersionAtLeast(output: string, min: readonly [number, number, number]): boolean {
  const version = /^ndf (\d+)\.(\d+)\.(\d+)$/.exec(output.trim())?.slice(1).map(Number);
  if (version === undefined) return false;
  const at = min.findIndex((n, i) => version[i] !== n);
  return at === -1 || (version[at] ?? 0) > (min[at] ?? 0);
}
/** `ndf supervisor --order` を受ける最初の版（devbasex/ai-plugins#6624）。`--status` は受けることを知らせないので、版の数字で見分ける */
const ORDER_VERSION = [12, 4, 31] as const;
/** `ndf supervisor` が順番待ちの並び順を受ける版か。`output` は `ndf --version` の出力 */
export const ndfTakesOrder = (output: string): boolean => ndfVersionAtLeast(output, ORDER_VERSION);
/** `ndf supervisor --status` のうち、人の承認か回答を待つ項目（リリースの確認・リリースの PR の承認・Issue の承認と質問）。形の残りは読む側が見る */
export const ndfSupervisorAsking = z.looseObject({ kind: z.enum(["release", "issue"]), name: z.string().min(1), result: z.literal("asking"), repo: z.string().nullish() });

// `ndf ask`（NDF の判断の材料を持つ質問）。回答を待つ質問を読み、回答を渡す。形は NDF の contracts/schemas/ask.schema.json の question。
// 回答済みと取り下げたものも読み（`--all`。NDF 12.3.19 から）、計画の行が指す質問を見分ける（decisions.md の「人に問うもののただ 1 つの元」）
export const NDF_ASK_LIST_ARGS = ["--output-format=json", "ask", "list", "--all"] as const;
/**
 * セッションの中の会話が、自分のセッションの再起動を持ち主に頼む `ndf ask` の質問の区分（session-restarts.md の「会話から頼む」）。
 * 文の正本は `session.sh` の `restart_guide` で、フロントはこの区分の質問に「再起動」と「再起動しない」を出す
 */
export const RESTART_ASK_SOURCE = "ndf-ask:session-restart";
/** 再起動を聞く依頼 1 つの文。`target` の場所（place）は、動いている会話とバージョンを書き出したファイルを、コンテナの中の手順（`ask-restart`）が入れる */
type RestartAsk = {
  readonly source: typeof RESTART_ASK_SOURCE;
  readonly asks_for: "choice";
  readonly target: { readonly kind: "inline"; readonly title: string };
  readonly premise: string;
  readonly problem: string;
  readonly to_decide: string;
  readonly happens_next: string;
  readonly question: string;
  readonly findings: readonly string[];
  readonly options: readonly { readonly label: string; readonly changes: string }[];
  readonly recommendation: { readonly option: string; readonly reason: string };
  readonly reversible: string;
};
/**
 * NDF のメジャーバージョンの違いでバトラーを立てられないときに、nd ランタイムが再起動するかを聞く依頼（`ndf ask open` に渡す。session-restarts.md の「バージョンの違いで再起動を聞く」）。
 * `running` は動いている会話の、`current` は今入っている NDF のメジャーバージョン。言語は、コンテナの中の手順がセッションの対話の言語で選び、日本語のほかは英語にする
 */
export const versionRestartAsks = (running: number, current: number): { readonly ja: RestartAsk; readonly en: RestartAsk } => ({
  ja: {
    source: RESTART_ASK_SOURCE,
    asks_for: "choice",
    target: { kind: "inline", title: "動いている会話と、今入っている NDF のバージョン" },
    premise: "nd-factory のセッション（AI の会話と、その裏で動く作業をまとめたもの）の話です。セッションは、開発の工程を進める道具の NDF を使って動いています。",
    problem: `NDF が ${running} から ${current} に上がりました。前のバージョンで動いている会話があるため、質問を先に捌くバトラー（人の代わりに質問を整理する AI の会話）を立てられません。放っておくと、人と話している会話も、次に切り替わるときに止まります。`,
    to_decide: "セッションを今再起動するかを決めます。再起動すると、バトラーが戻り、質問が整理されてから届くようになります。",
    happens_next: "「再起動」を押すと、引継ぎ文書を直し、裏の処理を区切ってからセッションを止め、同じ会話の続きから始めます。",
    question: "このセッションを再起動しますか",
    findings: [`動いている会話の NDF のメジャーバージョンは ${running}、今入っている NDF のメジャーバージョンは ${current} です。`, "バトラーの起動は、この違いを理由に続けて失敗しています。"],
    options: [
      { label: "再起動する", changes: "引継ぎ文書を直し、裏の処理を区切ってから止め、同じ会話の続きから始めます。バトラーも戻ります。" },
      { label: "再起動しない", changes: "質問は、人と話している会話が代わりに捌きます。その会話も、次に切り替わるときに止まります。NDF のメジャーバージョンがもう一度上がるまで、同じことは聞きません。" },
    ],
    recommendation: { option: "再起動する", reason: "人と話している会話が止まる前に、区切りのよい所で新しいバージョンへ移れるためです。" },
    reversible: "「再起動しない」を選んでも、後からセッションの「⋯」の「再起動」で、いつでも再起動できます。",
  },
  en: {
    source: RESTART_ASK_SOURCE,
    asks_for: "choice",
    target: { kind: "inline", title: "Running conversations and the installed NDF version" },
    premise: "This is about a session in nd-factory: an AI conversation together with the work running behind it. Sessions run on NDF, the tool that drives the development process.",
    problem: `NDF was upgraded from ${running} to ${current}. A conversation is still running on the earlier version, so the butler (an AI conversation that sorts out questions before they reach you) cannot start. If nothing is done, the conversation you talk to will also stop the next time it switches over.`,
    to_decide: "Decide whether to restart the session now. After a restart the butler is back, and questions are sorted out before they reach you.",
    happens_next: "When you press Restart, the handoff document is updated, background work is paused at a safe point, the session stops, and the same conversation continues.",
    question: "Restart this session?",
    findings: [`The running conversation uses NDF major version ${running}, and the installed NDF is major version ${current}.`, "The butler keeps failing to start because of this difference."],
    options: [
      { label: "Restart", changes: "The handoff document is updated, background work is paused at a safe point, and the same conversation continues after the restart. The butler also comes back." },
      { label: "Do not restart", changes: "The conversation you talk to handles questions instead. It will also stop the next time it switches over. You will not be asked again until the NDF major version goes up once more." },
    ],
    recommendation: { option: "Restart", reason: "You can move to the new version at a good stopping point, before the conversation you talk to stops." },
    reversible: "Even if you choose not to restart, you can restart at any time from the session's \"⋯\" menu.",
  },
});
/**
 * 計画の行（`ndf supervisor --status` の `asking`）の理由が回答の仕方に挙げる `ndf ask` の質問の ID（`ndf ask show <ID>`）。無ければ null。
 * その行は質問と同じ判断を指すので、人に問うただ 1 つの元は質問にし、計画の行をフロントに出さない（decisions.md の「人に問うもののただ 1 つの元」）
 */
export const askIdOf = (reason: string | null | undefined): string | null => /`ndf ask show ([0-9a-f]{32})`/.exec(reason ?? "")?.[1] ?? null;
/** 質問か検証依頼 1 件の全文を、セッションのコンテナの中で読むコマンド。フロントの「質問する」が、問い合わせの文に書く */
export const ndfAskShowCommand = (questionId: string): string => `ndf ask show ${questionId}`;
/** 質問か検証依頼 1 件の全文を読む引数。直した経緯は、一覧（NDF_ASK_LIST_ARGS）に無く、この全文だけが持つ */
export const ndfAskShowArgs = (questionId: string): string[] => ["--output-format=json", "ask", "show", questionId];
/**
 * 回答を渡す引数。step は検証依頼の「期待と違う」で違った手順の番号で、ほかの回答には付けない（NDF 12.4.6 から受ける）。
 * revision は人が読んだ中身が何回目の直しの後かで、質問に `revision` を返す版の NDF だけが受ける
 */
export function ndfAskAnswerArgs(answer: { readonly question_id: string; readonly option: string | null; readonly note: string | null; readonly by: string; readonly step?: number | undefined; readonly revision?: number | undefined }): string[] {
  return [
    "--output-format=json",
    "ask",
    "answer",
    answer.question_id,
    ...(answer.option === null ? [] : [`--option=${answer.option}`]),
    ...(answer.note === null ? [] : [`--note=${answer.note}`]),
    `--by=${answer.by}`,
    ...(answer.step === undefined ? [] : [`--step=${answer.step}`]),
    ...(answer.revision === undefined ? [] : [`--revision=${answer.revision}`]),
  ];
}

/** 質問を取り下げる引数（`ndf ask retract`。オーガナイザーが先に捌いて取り下げるとき。#1385） */
export const ndfAskRetractArgs = (questionId: string, reason: string): string[] => ["--output-format=json", "ask", "retract", questionId, `--reason=${reason}`];

/**
 * 検証依頼（`ndf ask` の kind が verification。NDF 12.4.6 から）の答えの語を、NDF の回答の名前（`--option`）へ当てる。
 * 名前は NDF の Skill `development-workflow` の `references/verification-request.md` の「回答」が決める
 */
export const NDF_VERIFY_OPTIONS = { as_expected: "期待どおり", different: "期待と違う", cannot: "できない" } as const satisfies Record<VerifyWord, string>;
