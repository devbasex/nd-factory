import { isSameRepository } from "@nd-factory/contracts/ndf-home";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { type Api, callOne, unknown } from "./development-api.ts";
import type { MachineId } from "./development-destination.ts";
import { callGh, DevelopmentError, findPull, firstLine, mustGh, runGh } from "./development-github.ts";
import type { RepositoryTree } from "./development-repository.ts";

// `.ndf/` の用意（docs/nd-factory/detail/ndf-settings.md の「.ndf/ の用意」）が出した Pull Request の状態と、AI がマージしてよいかの判断

/** 用意が Pull Request を出すブランチの名前の頭（session.sh の settings-prepare と同じ） */
const PREPARE_BRANCH = "nd-factory/ndf-prepare-";
/** `.ndf/` の Pull Request が出るまで待つ上限（docs/nd-factory/detail/development-start.md の「`.ndf/` を待つ時間」） */
export const NDF_WAIT_MS = 300_000;
/** 待つ間に状態を読む間隔 */
export const NDF_POLL_MS = 10_000;

/** GitHub の mergeable_state のうち、ブランチの保護を通るもの。unstable は、必須でない検査だけが落ちている */
const PASSES: ReadonlySet<string> = new Set(["clean", "unstable", "has_hooks"]);

const pullOf = z.object({ state: z.string(), sha: z.string(), branch: z.string(), from: z.string().nullable(), changed_files: z.int(), mergeable_state: z.string().nullable() });
type Pull = z.infer<typeof pullOf>;

export type NdfPull =
  | { readonly state: "settled"; readonly number?: number }
  | { readonly state: "missing" }
  /** 用意が失敗した理由 */
  | { readonly state: "failed"; readonly reason: string }
  /** prepared は、用意の記録にある Pull Request か */
  | { readonly state: "open"; readonly number: number; readonly pull: Pull; readonly prepared: boolean };

/** 本人の PC が受け取った、このリポジトリの用意。新しい順 */
async function preparationsOf(api: Api, machineIds: readonly MachineId[], repository: string) {
  const what = "`.ndf/` の用意の状態を読めない";
  const all = await Promise.all(
    machineIds.map(async (machine_id) => {
      const found = await callOne(what, async () => await api.call("ndf_setting_changes.get", [{ machine_id }]));
      if (!found.ok) throw unknown(what, found.reason);
      return found.item.pulls;
    }),
  );
  return all.flat().filter((row) => row.prepare === true && isSameRepository(row.repository, repository)).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

const WAITING: ReadonlySet<string> = new Set(["pending", "handed"]);
const FAILED: ReadonlySet<string> = new Set(["failed", "conflict", "expired", "withdrawn"]);

type Asked = { readonly gh: CommandRunner; readonly api: Api; readonly machineIds: readonly MachineId[]; readonly repository: string };

/** `.ndf/` の今の状態。recorded は、移行の記録にある Pull Request の番号 */
export async function readNdfPull({ gh, api, machineIds, repository }: Asked, tree: RepositoryTree, recorded: number | undefined): Promise<NdfPull> {
  if ([...tree.files.keys()].some((path) => path.startsWith(".ndf/"))) return { state: "settled" };
  const rows = await preparationsOf(api, machineIds, repository);
  const [latest] = rows;
  // 用意の記録は 30 日で消えるので、無ければ GitHub から探す。用意の途中なら、前のプロジェクトのための Pull Request と取り違えないように探さない
  const number = recorded ?? latest?.number ?? (latest !== undefined && WAITING.has(latest.state) ? null : await findPull(gh, repository, PREPARE_BRANCH));
  if (number === null) {
    if (latest?.state === "unchanged") return { state: "settled" };
    return latest !== undefined && FAILED.has(latest.state) ? { state: "failed", reason: [latest.problem ?? latest.state, latest.text].filter((part) => part !== "").join(": ") } : { state: "missing" };
  }
  const jq = "{state, sha: .head.sha, branch: .head.ref, from: .head.repo.full_name, changed_files, mergeable_state}";
  const pull = pullOf.parse(await mustGh(gh, `${repository} の .ndf/ の Pull Request を読めない`, `repos/${repository}/pulls/${number}`, jq));
  // マージしたか、人が閉じた
  if (pull.state !== "open") return { state: "settled", number };
  return { state: "open", number, pull, prepared: rows.some((row) => row.number === number) };
}

/** 変えるファイルの全部（名前を変えたものは前の名前も）が `.ndf/` の下にあるか */
async function changesOnlyNdf(gh: CommandRunner, repository: string, number: number, count: number): Promise<boolean> {
  const { code, stdout, stderr } = await runGh(gh, ["api", "--paginate", `repos/${repository}/pulls/${number}/files?per_page=100`, "--jq", ".[] | [.filename, .previous_filename // .filename] | tojson"]);
  if (code !== 0) throw new DevelopmentError(`${repository} の .ndf/ の Pull Request の中身を読めない: ${firstLine(stderr)}`);
  const files = stdout.split("\n").filter((line) => line !== "").map((line) => z.array(z.string()).parse(JSON.parse(line)));
  return files.length > 0 && files.length === count && files.flat().every((path) => path.startsWith(".ndf/"));
}

type OpenPull = Extract<NdfPull, { state: "open" }>;
type Refused = { readonly refused: string };

/** AI がマージしてよいか。してはいけなければ、人に任せる理由を返す。GitHub がまだマージできるかを調べている間は waiting */
export async function mergeableByAi(gh: CommandRunner, repository: string, { number, pull, prepared }: OpenPull): Promise<"ready" | "waiting" | Refused> {
  if (!prepared || !pull.branch.startsWith(PREPARE_BRANCH)) return { refused: "nd-factory の用意が作ったものと確かめられない" };
  if (!isSameRepository(repository, pull.from)) return { refused: "フォークから出ている" };
  if (!(await changesOnlyNdf(gh, repository, number, pull.changed_files))) return { refused: ".ndf/ の外のファイルを変える" };
  if (pull.mergeable_state === null || pull.mergeable_state === "unknown") return "waiting";
  if (!PASSES.has(pull.mergeable_state)) return { refused: `ブランチの保護を通らないか、衝突している（${pull.mergeable_state}）` };
  return "ready";
}

/** AI がマージする。してはいけないか、GitHub が断ったら、人に任せる理由を返す */
export async function mergeNdfPull(gh: CommandRunner, repository: string, open: OpenPull): Promise<"merged" | "waiting" | Refused> {
  const mergeable = await mergeableByAi(gh, repository, open);
  if (mergeable !== "ready") return mergeable;
  const { number, pull } = open;
  // sha を渡すと、調べた後に先頭のコミットが変わっていれば GitHub が断る
  const merged = await callGh(gh, `repos/${repository}/pulls/${number}/merge`, ".merged", { method: "PUT", body: { sha: pull.sha } });
  return merged.ok ? "merged" : { refused: `GitHub がマージを断った: ${merged.reason}` };
}
