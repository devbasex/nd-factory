import { z } from "zod";
import type { CommandRunner } from "./command.ts";

// サブリポジトリごとの巡回の設定（主リポジトリの NDF の設定 `queue.sub_patrols`）を読み、会話の AI に渡す説明にする
// （docs/nd-factory/detail/session-claude.md の「プロジェクトの設定の写し」）。値の正本は NDF にあり、写しは残さない

const KEY = "queue.sub_patrols";
/** サブリポジトリの clone の個人設定に付けた、前の印 */
const OLD_KEY = "queue.sub_repository";
/** `ndf settings` の答えを待つ長さ。hook の期限（10 秒）に収める */
const READ_MS = 3000;

/** 巡回の種類（NDF の設定に書く語）の、人が読む名前。知らない語は、そのまま出す */
const KIND_LABELS: ReadonlyMap<string, string> = new Map([
  ["discover", "課題発見"],
  ["debt", "負債の測定とリファクタリング"],
  ["health", "健全さの見張り"],
  ["stocktake", "棚卸し"],
  ["docs", "文書の巡回"],
]);

/** 1 つのサブリポジトリの値。`same_as_main` か、巡回する種類 → 頻度の項目 → 値。種類が 1 つも無ければ巡回しない */
const patrolValue = z.union([z.literal("same_as_main"), z.record(z.string(), z.record(z.string(), z.number()))]);
type PatrolValue = z.infer<typeof patrolValue>;
const settingAnswer = z.object({ items: z.tuple([z.object({ value: z.record(z.string(), patrolValue).nullable() })]) });
const schemaAnswer = z.object({ items: z.array(z.object({ key: z.string() })) });

/** 読んだ結果。`old` は、この設定を受けない版の NDF。`values` は、主リポジトリに設定が無ければ null */
export type SubPatrols = { readonly state: "old" } | { readonly state: "unread" } | { readonly state: "read"; readonly values: Readonly<Record<string, PatrolValue>> | null };

/** `ndf settings schema` の答え（断られたら null）から、この設定で動く版か。前の印も知っている版（12.18.0・12.19.0）は、まだ印でサブリポジトリを見分けるので数えない */
function takesPatrols(schema: unknown): boolean {
  if (schema === null) return false;
  const keys = new Set(schemaAnswer.parse(schema).items.map(({ key }) => key));
  return keys.has(KEY) && !keys.has(OLD_KEY);
}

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
    const answer = settingAnswer.safeParse(got);
    return answer.success ? { state: "read", values: answer.data.items[0].value } : { state: "unread" };
  } catch {
    return { state: "unread" };
  }
}

const NEEDED = "利用者が求めたものと、主リポジトリの開発・運用に必要なもの";
const NO_OTHERS = "どちらでもない改善は、見つけても起票も着手もしない。";

/** この設定を受けない版の NDF での説明。サブリポジトリの clone の個人設定で見分ける */
const OLD_RULE = `サブリポジトリで流してよいものは、その clone で ndf settings get ${OLD_KEY} を打って見分ける。個人設定（scope が local）の値が false のサブリポジトリは、巡回を戻したものなので、主リポジトリと同じに扱い、見つけた改善の起票と着手をしてよい。それ以外（値が true か、scope が default で値を書いていないもの）で流してよいのは、${NEEDED}だけである。${NO_OTHERS}`;

const kindText = ([kind, frequency]: readonly [string, Readonly<Record<string, number>>]): string => {
  const written = Object.entries(frequency).map(([field, value]) => `${field}=${value}`);
  return `${KIND_LABELS.get(kind) ?? kind}${written.length === 0 ? "" : `（${written.join("、")}）`}`;
};

function valueText(values: Readonly<Record<string, PatrolValue>> | null, repo: string): string {
  if (values === null) return "まだ選んでいない（主リポジトリに設定が無いので、NDF は独立したリポジトリとして扱い、巡回が始まることがある）";
  // NDF は、リポジトリの名前の大文字と小文字を区別しない
  const value = Object.entries(values).find(([name]) => name.toLowerCase() === repo.toLowerCase())?.[1];
  if (value === undefined) return "まだ選んでいない（NDF は、棚卸しと文書の巡回だけを行う）";
  if (value === "same_as_main") return "メインと同じ";
  const kinds = Object.entries(value);
  return kinds.length === 0 ? "巡回しない" : `選んだ種類だけ: ${kinds.map(kindText).join("、")}`;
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
