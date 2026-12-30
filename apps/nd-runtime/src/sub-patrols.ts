import type { SubPatrolReading } from "@nd-factory/contracts/rows/local/sub-patrols";
import { OLD_SUB_REPOSITORY_KEY as OLD_KEY, readSubPatrol, SUB_PATROLS_KEY as KEY, takesSubPatrols } from "@nd-factory/core/sub-patrols";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";

// サブリポジトリごとの巡回の設定（主リポジトリの NDF の設定 `queue.sub_patrols`）を読み、会話の AI に渡す説明にする
// （docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。値の正本は NDF にある。会話へ伝えた値だけを、次に伝えるかを見分けるために hook が会話ごとに控える（session-project.ts の toldProject）

/** `ndf settings` の答えを待つ長さ。混んだマシンで 3.6 秒かかった。hook の期限（10 秒）に、起動とほかの読み書きの分を残して収める */
const READ_MS = 6000;

/** 巡回の種類（NDF の設定に書く語）の、人が読む名前。知らない語は、そのまま出す */
const KIND_LABELS: ReadonlyMap<string, string> = new Map([
  ["discover", "課題発見"],
  ["debt", "負債の測定とリファクタリング"],
  ["health", "健全さの見張り"],
  ["stocktake", "棚卸し"],
  ["docs", "文書の巡回"],
]);

const settingAnswer = z.object({ items: z.tuple([z.object({ value: z.record(z.string(), z.unknown()).nullable() })]) });
const schemaAnswer = z.object({ items: z.array(z.object({ key: z.string() })) });

/** 読んだ結果。`old` は、この設定を受けない版の NDF。`values` は、主リポジトリに設定が無ければ null */
export const subPatrols = z.discriminatedUnion("state", [
  z.object({ state: z.literal("old") }).readonly(),
  z.object({ state: z.literal("unread") }).readonly(),
  z.object({ state: z.literal("read"), values: z.record(z.string(), z.unknown()).readonly().nullable() }).readonly(),
]);
export type SubPatrols = z.infer<typeof subPatrols>;

/** `ndf settings schema` の答え（断られたら null）から、この設定で動く版か */
const takesPatrols = (schema: unknown): boolean => schema !== null && takesSubPatrols(new Set(schemaAnswer.parse(schema).items.map(({ key }) => key)));

/** どのサブリポジトリの値も、知っている形か */
const isReadable = (values: Readonly<Record<string, unknown>> | null): boolean => Object.keys(values ?? {}).every((name) => readSubPatrol(values, name) !== null);

/** 主リポジトリの clone `main` で設定を読む */
export async function readSubPatrols(ndf: CommandRunner, main: string): Promise<SubPatrols> {
  const ask = async (...args: string[]): Promise<unknown> => {
    const { code, stdout } = await ndf(["settings", ...args], { cwd: main, timeoutMs: READ_MS });
    return code === 0 ? JSON.parse(stdout) : null;
  };
  try {
    // 設定のファイルが壊れているときも、知らないキーと同じ終了コードで断るので、受けるかはキーの一覧で見分ける
    const [schema, got] = await Promise.all([ask("schema"), ask("get", KEY)]);
    if (!takesPatrols(schema)) return { state: "old" };
    const values = settingAnswer.parse(got).items[0].value;
    return isReadable(values) ? { state: "read", values } : { state: "unread" };
  } catch {
    return { state: "unread" };
  }
}

const NEEDED = "利用者が求めたものと、主リポジトリの開発・運用に必要なもの";
const NO_OTHERS = "どちらでもない改善は、見つけても起票も着手もしない。";

/** サブリポジトリの Issue を計画で流すのに要るもの。ラベルは session.sh が計画へ加えるときの範囲（sub_scope）、行は NDF がサブリポジトリの Issue に求めるもの */
export const SUB_ISSUE_RULE =
  "サブリポジトリの Issue を計画で流すには、ラベル nd-factory-needs と、本文の「必要な理由: 要望」（利用者が求めたもの）か「必要な理由: owner/repo#番号」（それを必要とする主リポジトリの Issue）の行の、両方が要る。どちらかが無い Issue は計画の範囲の外になり、承認の後も始まらない。";

/** この設定を受けない版の NDF での説明。サブリポジトリの clone の個人設定で見分ける */
const OLD_RULE = `サブリポジトリで流してよいものは、その clone で ndf settings get ${OLD_KEY} を打って見分ける。個人設定（scope が local）の値が false のサブリポジトリは、巡回を戻したものなので、主リポジトリと同じに扱い、見つけた改善の起票と着手をしてよい。それ以外（値が true か、scope が default で値を書いていないもの）で流してよいのは、${NEEDED}だけである。${NO_OTHERS}`;

const kindText = ({ kind, frequency }: Extract<SubPatrolReading, { readonly mode: "chosen" }>["kinds"][number]): string => {
  const written = frequency.map(({ trigger, every }) => `${trigger}=${every}`);
  return `${KIND_LABELS.get(kind) ?? kind}${written.length === 0 ? "" : `（${written.join("、")}）`}`;
};

const isUnset = (values: Readonly<Record<string, unknown>> | null, repo: string): boolean => (readSubPatrol(values, repo) ?? { mode: "unset" }).mode === "unset";

function valueText(values: Readonly<Record<string, unknown>> | null, repo: string): string {
  const value = readSubPatrol(values, repo);
  if (value === null || value.mode === "unset") return "まだ選んでいない（「巡回しない」を書く Pull Request のマージを待つ間は、計画に加えていない）";
  if (value.mode === "same_as_main") return "メインと同じ";
  return value.mode === "none" ? "巡回しない" : `選んだ種類だけ: ${value.kinds.map(kindText).join("、")}`;
}

/** 計画へ加えてよいサブリポジトリと、値を待つ間は加えないものの説明 */
export function subPlanText(patrols: SubPatrols, subs: readonly string[]): string {
  const allowed = "利用者の許可が出ているものとみなし、利用者に問わずに ndf supervisor の計画へ加えてよい。";
  if (patrols.state === "old") return `サブリポジトリは、${allowed}`;
  if (patrols.state === "unread") return "サブリポジトリは、巡回の設定を確かめるまで、ndf supervisor の計画へ加えない。";
  const waiting = subs.filter((repo) => isUnset(patrols.values, repo));
  if (waiting.length === 0) return `サブリポジトリは、${allowed}`;
  const joinable = subs.filter((repo) => !waiting.includes(repo));
  return [
    ...(joinable.length === 0 ? [] : [`サブリポジトリ ${joinable.join("、")} は、${allowed}`]),
    `サブリポジトリ ${waiting.join("、")} は、巡回をまだ選んでいないので、ndf supervisor の計画へ加えない。加えても nd-factory が外す。nd-factory が主リポジトリに「巡回しない」を書く Pull Request を作り、マージされて主リポジトリの clone に値が入ると、計画へ加える。その Pull Request が閉じられていれば、値を書く Pull Request がマージされるまで加えない。`,
    "主リポジトリが非公開でなく、サブリポジトリが公開と確かめられないときは、サブリポジトリの名前が公開されるので、nd-factory はその Pull Request を自動では作らず、計画に加えないまま残す。名前を公開してよければ人が値を書く。あなたも、名前を公開してよいと利用者に確かめるまで、値・コミット・Pull Request に名前を書かない。",
  ].join("\n");
}

/** サブリポジトリ `subs`（owner/name）の巡回と、そこで流してよいものの説明 */
export function subPatrolsText(patrols: SubPatrols, subs: readonly string[]): string {
  if (patrols.state === "old") return OLD_RULE;
  if (patrols.state === "unread") return `サブリポジトリの巡回の設定を読めなかった。主リポジトリの clone で ndf settings get ${KEY} を打って確かめる。確かめるまで、サブリポジトリで流してよいのは、${NEEDED}だけである。${NO_OTHERS}`;
  return [
    `サブリポジトリの巡回（主リポジトリの .ndf/settings.json の ${KEY}。変えるには、主リポジトリでこの値を変える Pull Request を作る。マージされると効く）:`,
    ...subs.map((repo) => `- ${repo}: ${valueText(patrols.values, repo)}`),
    `「メインと同じ」のサブリポジトリは、主リポジトリと同じに扱い、見つけた改善の起票と着手をしてよい。それ以外のサブリポジトリで流してよいのは、${NEEDED}と、上に挙げた巡回が起票したものだけである。それ以外の改善は、見つけても起票も着手もしない。`,
  ].join("\n");
}
