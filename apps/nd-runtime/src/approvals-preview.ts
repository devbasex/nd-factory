import { redact } from "@nd-factory/core/redact";
import { createCommandRunner } from "./command.ts";
import type { Io } from "./io.ts";
import { ASK_STEP } from "./session-asks.ts";
import { type PlaceApprovals, readSessionApprovals, type SessionPlace } from "./session-approvals.ts";

// セッションのコンテナの中の `nd-approvals`（docs/nd-factory/detail/session-containers.md の「承認の行を確かめる」）。
// nd ランタイムがこのコンテナから画面へ送る承認の行を、同じ読み方（readSessionApprovals）で読み、1 行ずつ出す。
// サーバーの側の重ね合わせと画面の描き方は、ここでは見えない

/** 今のコンテナを指す場所。コンテナの ID はサーバーへ送らないので、見分けるための仮の値 */
const THIS_CONTAINER = "this-container";
/** 同じ判断が 2 行以上で出ているときの印 */
export const OVERLAP_MARK = "[重なり]";

const USAGE = `使い方: nd-approvals
  nd ランタイムがこのコンテナから画面へ送る承認の行を、1 行ずつ出す（種類・リポジトリ・Issue・工程・digest・内容）。
  同じ Issue に 2 行以上あれば、行の頭に ${OVERLAP_MARK} を付ける`;

/** 行の種類。承認の行の元（`ndf run`・計画・`ndf ask` の質問か検証依頼） */
function kindOf({ source, step }: PlaceApprovals["approvals"][number]): string {
  if (source === "run") return "ndf run";
  if (source === "plan") return "計画";
  return step === ASK_STEP ? "質問" : "検証依頼";
}

/** 承認の行を 1 行ずつの文にする。同じリポジトリの同じ Issue か同じ digest が 2 行以上あれば、どれにも印を付ける。最後に件数の行を足す */
export function approvalLines(places: readonly PlaceApprovals[]): string[] {
  const rows = places.flatMap(({ approvals }) => approvals);
  const keys = rows.map(({ repository, issue, digest }) => [issue === null ? null : `${repository.toLowerCase()}#${issue}`, digest] as const);
  const count = new Map<string, number>();
  for (const key of keys.flat()) if (key !== null) count.set(key, (count.get(key) ?? 0) + 1);
  let overlaps = 0;
  const lines = rows.map((row, i) => {
    const overlap = (keys[i] ?? []).some((key) => key !== null && (count.get(key) ?? 0) > 1);
    if (overlap) overlaps += 1;
    // 内容は伏せ字を通す。資料（material）は出さない
    const what = redact(row.what) as string;
    const fields = [kindOf(row), row.repository, row.issue === null ? "-" : `#${row.issue}`, row.step, row.digest, what];
    return `${overlap ? `${OVERLAP_MARK} ` : ""}${fields.join("\t")}`;
  });
  return [...lines, `承認の行: ${rows.length} 行（重なり: ${overlaps} 行）`];
}

/** `nd-approvals`。今のコンテナで承認の行を読み、出す。読めなければ 1 */
export async function ndApprovalsCommand(args: readonly string[], io: Io, run: SessionPlace["run"] = (command) => createCommandRunner(command)): Promise<number> {
  if (args.length > 0) {
    io.err(USAGE);
    return 2;
  }
  const places = await readSessionApprovals([{ container_id: THIS_CONTAINER, run }]);
  if (places.length === 0) {
    io.err("承認の行を読めませんでした。セッションのコンテナの中で、リポジトリのクローン（/work/<名前>）と ndf があるかを確かめてください");
    return 1;
  }
  for (const line of approvalLines(places)) io.out(line);
  return 0;
}
