import { shortSessionId } from "@nd-factory/contracts/rows/local";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { refusesStart } from "./machine-rest.ts";
import { containerKey } from "./session-list.ts";

// 新しいセッション（docs/nd-factory/detail/web-screens.md の「セッションを始めてから指示するまで」）の、フロントを持たない判定。
// 選べるマシンと選べない理由・リポジトリの状態・勧める作業を決める

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

/** マシンを選べない理由。null は選べる */
export type MachineBlock = "resting" | "offline" | "pending" | "suspended" | "paused" | "outdated" | "dockerUnknown" | "dockerUnavailable" | "dockerTooOld" | "storageReserving" | "dockerNotRestarted" | "authReading" | "authMissing" | "teamOff";

/** 必須の NDF の認証がそろっているか。reading は読んでいる途中、unknown は読めなかった */
export type MachineAuth = "ready" | "missing" | "reading" | "unknown";

export type MachineChoice = { machine: MachineRow; block: MachineBlock | null };

/**
 * マシンに指示が届かない理由と、使えない理由。始める・再開するときは、休ませた PC も断る startBlock を使う。直す順（つながる → 動作環境 → NDF の認証 → 使用するチーム）の最初の 1 つだけを返す。
 * teamId が null なら使用するチームを、auth が unknown なら NDF の認証を見ない
 */
export function machineBlock(machine: MachineRow, teamId: string | null, auth: MachineAuth): MachineBlock | null {
  if (machine.state === "pending" || machine.state === "suspended") return machine.state;
  if (machine.state !== "online") return "offline";
  if (machine.paused) return "paused";
  if (machine.runtime_outdated) return "outdated";
  // containers と enabled_team_ids は、この項目ができる前に端末へ置いた写しには無い
  const containers = machine.containers ?? null;
  if (containers === null) return "dockerUnknown";
  if (containers === "docker_unavailable") return "dockerUnavailable";
  if (containers === "docker_too_old") return "dockerTooOld";
  if (containers === "storage_reserving") return "storageReserving";
  if (containers === "docker_not_restarted") return "dockerNotRestarted";
  // 読めなかったときは止めない。足りなければ、準備の段階が失敗として出す
  if (auth === "reading") return "authReading";
  if (auth === "missing") return "authMissing";
  const enabled = machine.enabled_team_ids ?? null;
  if (teamId !== null && enabled !== null && !enabled.includes(teamId)) return "teamOff";
  return null;
}

/** セッションを始める・再開する・再起動するときに、マシンを使えない理由。API は、休ませた PC をほかの理由より先に断る */
export const startBlock = (machine: MachineRow, teamId: string | null, auth: MachineAuth): MachineBlock | null => (refusesStart(machine) ? "resting" : machineBlock(machine, teamId, auth));

/** 選べるマシンを、空いているメモリの多い順に先に並べ、選べないマシンを理由と後に並べる。teamId はプロジェクトのチーム */
export function machineChoices(machines: readonly MachineRow[], teamId: string | null, authOf: (machineId: string) => MachineAuth): MachineChoice[] {
  const free = (m: MachineRow) => m.free_memory_bytes ?? -1;
  return machines
    .map((machine) => ({ machine, block: startBlock(machine, teamId, authOf(machine.machine_id)) }))
    .sort((a, b) => Number(a.block !== null) - Number(b.block !== null) || free(b.machine) - free(a.machine) || a.machine.name.localeCompare(b.machine.name));
}

/** 理由の文言のキー */
export const BLOCK_KEYS: Record<MachineBlock, MessageKey> = {
  resting: "local.start.block.resting",
  offline: "local.start.block.offline",
  pending: "local.start.block.pending",
  suspended: "local.start.block.suspended",
  paused: "local.start.block.paused",
  outdated: "local.start.block.outdated",
  dockerUnknown: "local.start.block.dockerUnknown",
  dockerUnavailable: "local.start.block.dockerUnavailable",
  dockerTooOld: "local.start.block.dockerTooOld",
  storageReserving: "local.start.block.storageReserving",
  dockerNotRestarted: "local.start.block.dockerNotRestarted",
  authReading: "local.start.block.authReading",
  authMissing: "local.start.block.authMissing",
  teamOff: "local.start.block.teamOff",
};

/** 理由を所有PC の設定で直すときの、リンクの文言と開く項目 */
export type BlockFix = { readonly labelKey: MessageKey; readonly item: "environment" | "auth" };

const CHECK: BlockFix = { labelKey: "local.start.fix.check", item: "environment" };
const UPDATE: BlockFix = { labelKey: "local.start.fix.update", item: "environment" };

/** 理由ごとの次の一手。認証を読んでいる途中は、待てば決まるので持たない */
export const BLOCK_FIXES: Record<MachineBlock, BlockFix | null> = {
  resting: CHECK,
  offline: CHECK,
  pending: CHECK,
  suspended: CHECK,
  paused: CHECK,
  outdated: UPDATE,
  dockerUnknown: UPDATE,
  dockerUnavailable: CHECK,
  dockerTooOld: CHECK,
  storageReserving: CHECK,
  dockerNotRestarted: CHECK,
  authReading: null,
  authMissing: { labelKey: "local.start.fix.auth", item: "auth" },
  teamOff: { labelKey: "local.start.fix.team", item: "environment" },
};

/** 空いているメモリを GB で出す（小数 1 桁）。知らせていなければ null */
export const freeGb = (machine: MachineRow): string | null => (machine.free_memory_bytes == null ? null : (machine.free_memory_bytes / 1024 ** 3).toFixed(1));

/** プロジェクトに足すサブの候補。そのプロジェクトに登録済みのリポジトリは出さない。ほかのプロジェクトのものは出す（大文字と小文字は区別しない） */
export function unregisteredRepos(candidates: readonly string[], registered: readonly string[]): string[] {
  const taken = new Set(registered.map((name) => name.toLowerCase()));
  return candidates.filter((name) => !taken.has(name.toLowerCase()));
}

// ---- 開始のページ ----

/**
 * リポジトリの状態。openIssues は本人が担当者の Issue があること（unassigned は、ほかに担当者のいない Issue の数）、unassigned は本人の担当が無く、
 * 担当者のいない Issue だけがあること（#2235）、continued は前のセッションの引継ぎ文書を選んで始めたこと（label は前のセッションの呼び名、name は文書の名前）、
 * stopped は停止中のセッションがあること、interrupted はそこに中断したキューか実行もあること、unknown は判定できないこと
 */
export type RepoSituation =
  | { kind: "continued"; label: string; name: string }
  | { kind: "ndfMissing" }
  | { kind: "noIssues" }
  | { kind: "openIssues"; count: number; unassigned: number }
  | { kind: "unassigned"; count: number }
  | { kind: "stopped"; container: ContainerRow }
  | { kind: "interrupted"; container: ContainerRow }
  | { kind: "runningElsewhere"; container: ContainerRow }
  | { kind: "unknown" };

/** 開いている Issue の数。mine は本人が担当者のもの（本人の GitHub の名前が分からなければ、担当者によらない全部）、unassigned は担当者のいないもの（分からなければ 0） */
export type IssueCounts = { mine: number; unassigned: number };

export type SituationFacts = {
  // 開いているセッションのコンテナ
  self: Pick<ContainerRow, "session_id" | "repository"> & { continue_from?: ContainerRow["continue_from"] };
  // 自分のすべてのマシンのセッションのコンテナ。読めていなければ null
  containers: readonly ContainerRow[] | null;
  // 中断したキューか実行のある、止まったセッションの鍵
  interrupted: ReadonlySet<string>;
  // NDF の設定がリポジトリにあるか。読めなければ null
  ndf: boolean | null;
  // 開いている Issue の数。読めなければ null
  openIssues: IssueCounts | null;
};

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** 前のセッションのクローンで分かった、リポジトリの値。branches と、載せなかった残りの数の remaining は、いちばん新しく始めたセッションのもの。知らせたものが無ければ、ndf は null で候補は空 */
export function knownRepository(containers: readonly ContainerRow[], repository: string): { ndf: boolean | null; branches: readonly string[]; remaining?: number | undefined } {
  // repository_facts は、この項目ができる前に端末へ置いた写しには無い
  const known = containers
    .filter((c) => sameRepo(c.repository, repository) && (c.repository_facts ?? null) !== null)
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
    .flatMap((c) => (c.repository_facts === null ? [] : [c.repository_facts]));
  const [latest] = known;
  // 設定は後から足すものなので、1 つでもあると知らせていれば、ある
  return latest === undefined ? { ndf: null, branches: [] } : { ndf: known.some((f) => f.ndf), branches: latest.branches, remaining: latest.branches_remaining };
}

/** 同じリポジトリの、開くか再開できるセッション。動いているものを先に見て、無ければ停止中のものにする。どちらも最後に使った 1 つを返す */
export function existingSession(containers: readonly ContainerRow[], repository: string): Extract<RepoSituation, { kind: "stopped" | "runningElsewhere" }> | null {
  const same = containers.filter((c) => sameRepo(c.repository, repository)).sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  const running = same.find((c) => c.state === "running");
  if (running !== undefined) return { kind: "runningElsewhere", container: running };
  const stopped = same.find((c) => c.state === "stopped");
  return stopped === undefined ? null : { kind: "stopped", container: stopped };
}

/**
 * 状態を、前のセッションから続けたか → ほかのセッションの様子 → NDF の設定 → Issue の順に決める。決めるのに要る値が読めなければ unknown。
 * 続きから始めたセッションでは、前のセッションを開く・再開する勧めを出さない（前のセッションは停止したので、勧めると戻ってしまう）
 */
export function repoSituation({ self, containers, interrupted, ndf, openIssues }: SituationFacts): RepoSituation {
  const from = self.continue_from;
  if (from !== undefined) {
    const before = containers?.find((c) => c.session_id === from.session_id);
    return { kind: "continued", label: before === undefined ? from.name : before.short_id === null ? (before.name ?? from.name) : shortSessionId(before.short_id), name: from.name };
  }
  if (containers === null) return { kind: "unknown" };
  const existing = existingSession(containers.filter((c) => c.session_id !== self.session_id), self.repository);
  if (existing?.kind === "stopped" && interrupted.has(containerKey(existing.container))) return { kind: "interrupted", container: existing.container };
  if (existing !== null) return existing;
  if (ndf === false) return { kind: "ndfMissing" };
  if (openIssues === null) return { kind: "unknown" };
  const { mine, unassigned } = openIssues;
  if (mine > 0) return { kind: "openIssues", count: mine, unassigned };
  return unassigned > 0 ? { kind: "unassigned", count: unassigned } : { kind: "noIssues" };
}

/** 勧める作業。prompt は入力欄に入れる文、open はほかのセッションへ移ること、resume は止めたセッションを再開すること */
export type Suggestion = { title: MessageKey; note: MessageKey; action: { prompt: MessageKey } | { open: ContainerRow } | { resume: ContainerRow } };

type Known = Exclude<RepoSituation["kind"], "unknown">;
const keysOf = <K extends Known>(kind: K) => ({ heading: `local.start.suggest.${kind}.heading`, title: `local.start.suggest.${kind}.title`, note: `local.start.suggest.${kind}.note` }) as const;

/** 状態ごとの、見出しと勧める作業 1 つと、文言に差し込む値。unknown では勧めない */
export function suggestionFor(situation: RepoSituation): { heading: MessageKey; suggestion: Suggestion; params: Record<string, string> } | null {
  if (situation.kind === "unknown") return null;
  const { heading, title, note } = keysOf(situation.kind);
  let action: Suggestion["action"];
  if (situation.kind === "stopped" || situation.kind === "interrupted") action = { resume: situation.container };
  else if (situation.kind === "runningElsewhere") action = { open: situation.container };
  else action = { prompt: `local.start.suggest.${situation.kind}.prompt` };
  // 続ける文はフロントで組み、引継ぎ文書の中の文は入れない（文書に混ざった指示が本人の文として届かないように）
  const params: Record<string, string> = situation.kind === "openIssues" || situation.kind === "unassigned" ? { n: String(situation.count) } : situation.kind === "continued" ? { label: situation.label, name: situation.name } : {};
  return { heading, suggestion: { title, note, action }, params };
}

/** 最初の 1 件の案内と重なるので、案内が開いている間は勧めない状態。前のセッションの続きと、ほかのセッションを開く・再開する勧めは残す */
export const GUIDED: ReadonlySet<RepoSituation["kind"]> = new Set(["ndfMissing", "noIssues", "openIssues", "unassigned"]);

/** ほかの作業（1 件だけ実装・調査・相談・質問）。押すと文を入力欄に入れる */
export const OTHER_WORK = ["one", "investigate", "consult", "question"] as const;
