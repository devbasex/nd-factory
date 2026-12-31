import type { ConfirmedDestination } from "@nd-factory/contracts/development/confirmation";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import type { Clock } from "@nd-factory/core/clock";
import { type DevelopmentNow, isHandedOver } from "@nd-factory/core/development/next-step";
import type { CommandRunner } from "./command.ts";
import type { Api } from "./development-api.ts";
import { type Handed, handedOf } from "./development-content.ts";
import { type Destination, destinationOf, type MachineId, machinesOf, projectsWithMain, sessionsOf, usableConfirmationsOf } from "./development-destination.ts";
import { enteredState, ownPaths } from "./development-documents.ts";
import { DevelopmentError } from "./development-github.ts";
import { type NdfPull, readNdfPull } from "./development-ndf.ts";
import { type FiledRecord, isHandedBefore, isOnboarding, type Records, type RecordStore, replaceRecord } from "./development-records.ts";
import { contentsIn, findRepository, type FoundRepository, readTree, type RepositoryTree } from "./development-repository.ts";
import { startSession } from "./development-session.ts";

// 開発への移行の、記録・GitHub・API の今の状態を読む（docs/nd-factory/detail/development-start.md の「進め方」）。
// 段を決めるのは packages/core/src/development/next-step.ts、段を行うのは development-next.ts で、GitHub と API のものは変えない。
// 記録だけは、分かったこと（プロジェクト・使える印・Pull Request の番号）を ndf-home へ残す

/** ミッションのセッションのコンテナから読むもの */
type Mission = {
  /** ndf-home のリポジトリ */
  readonly home: string;
  /** このセッションの番号（S12 の 12）。分からなければ null */
  readonly session: number | null;
  /** 登録済みのシークレットの値。読めなければ投げる */
  readonly secrets: () => Promise<readonly string[]>;
};
export type Asked = {
  readonly folder: string;
  /** 同じリポジトリをメインに持つプロジェクトが複数あるときに選んだもの */
  readonly project: ConfirmedDestination["project_id"] | undefined;
  /** セッションを始める PC。無ければ、ミッションのセッションの動いている PC */
  readonly machine: MachineId | undefined;
};
export type NextDeps = {
  readonly gh: CommandRunner;
  readonly api: Api;
  /** セッションを始める部品が API を呼ぶのに使う */
  readonly session: { readonly secrets: string; readonly doFetch: typeof fetch };
  readonly store: RecordStore;
  readonly clock: Clock;
  readonly mission: Mission;
  readonly sleep: (ms: number) => Promise<void>;
  readonly out: (value: object) => void;
};

/** 段の全部に渡す、進める移行と部品 */
export type Flow = NextDeps & { readonly asked: Asked };

/** 1 回の読み直しで分かったこと。先の段が済んでいなければ、後の段のものは読まずに null のまま */
export type Seen = {
  readonly record: DevelopmentRecord;
  readonly records: Records;
  readonly now: DevelopmentNow;
  readonly repository: FoundRepository | null;
  readonly tree: RepositoryTree | null;
  readonly handed: Handed;
  readonly destination: Destination | null;
  readonly machineId: MachineId | null;
  /** 見える全部の PC。.ndf/ の用意をどの PC が受け取ったかを探すのに使う */
  readonly machineIds: readonly MachineId[];
  readonly closedDocuments: boolean;
  readonly ndf: NdfPull | null;
};

const NOT_REACHED: DevelopmentNow = { repository: "missing", project: "missing", confirmed: false, machine_ready: false, documents: "missing", ndf: "missing", issue_files: [], session_failed: false };

/** 記録を替えて ndf-home へ残す。替えた後の記録を返す */
export async function saveRecord({ store, asked: { folder } }: Flow, record: DevelopmentRecord, change: Partial<DevelopmentRecord>): Promise<DevelopmentRecord> {
  const before: FiledRecord = { folder, record };
  const next = { ...record, ...change };
  await replaceRecord(store, before, next);
  return next;
}

export const sessionNow = async ({ session, clock }: Flow, record: DevelopmentRecord) =>
  await startSession(record.session, { repository: record.repository?.name ?? "", firstMessage: "", target: null, retryWith: () => "" }, { ...session, clock, save: async () => undefined });

/** ミッションのセッションの動いている PC。指定があればそれ */
async function machineOf({ api, mission, asked }: Flow, record: DevelopmentRecord): Promise<MachineId> {
  const chosen = asked.machine ?? record.session?.machine_id ?? (await sessionsOf(api)).find(({ short_id }) => mission.session !== null && short_id === mission.session)?.machine_id;
  if (chosen === undefined) throw new DevelopmentError("セッションを始める PC が分からない。--machine <PC の ID> を付けて、もう一度実行する");
  return chosen;
}

/** 記録のフォルダの、今の中身と渡す先に付いた印。変わっていれば記録を替え、無ければ null */
async function confirmedRecord(flow: Flow, { record, records, handed, destination, repository }: Seen): Promise<DevelopmentRecord | null> {
  const { api, store, out, asked: { folder } } = flow;
  if (isHandedBefore(record)) return record;
  const ids = await usableConfirmationsOf(api, record, handed, destination!, repository!);
  const { confirmed } = record;
  if (confirmed !== undefined && ids.includes(confirmed.confirmation_id)) return record;
  const [confirmation_id] = ids;
  if (confirmation_id === undefined) return null;
  const next = { commit: records.commit, confirmation_id };
  if (confirmed === undefined) return await saveRecord(flow, record, { confirmed: next });
  // 中身が前に確かめた版と違えば、入れた文書も新しい版で入れ直す
  const before = await store.at(confirmed.commit).files(folder).then((files) => handedOf(files).digest, () => null);
  if (before === handed.digest) return await saveRecord(flow, record, { confirmed: next });
  if (record.documents !== undefined && "pull" in record.documents) out({ note: `文書を新しい版で入れ直す。前の版の Pull Request #${record.documents.pull} がまだ開いていれば、マージせずに閉じてもらう` });
  const { documents: _before, ...rest } = record;
  await replaceRecord(store, { folder, record }, { ...rest, confirmed: next });
  return { ...rest, confirmed: next };
}

/** 分かったことを足す */
const learned = (seen: Seen, now: Partial<DevelopmentNow>, more: Omit<Partial<Seen>, "now"> = {}): Seen => ({ ...seen, ...more, now: { ...seen.now, ...now } });

async function observeRepository({ gh }: Flow, seen: Seen): Promise<Seen> {
  const { record, handed } = seen;
  if (record.repository?.id === undefined) return seen;
  const repository = await findRepository(gh, `repositories/${record.repository.id}`);
  if (repository === null) return seen;
  const tree = await readTree(gh, repository.name);
  const own = tree === null || record.documents === undefined ? undefined : ownPaths(tree, record.documents.folder, handed.documents);
  return learned(seen, { repository: contentsIn(tree, own) }, { repository, tree });
}

/** 記録にまだ無いプロジェクトを、リポジトリをメインに持つものから 1 つ選ぶ。無ければ null */
async function chosenProject({ api, asked }: Flow, repository: FoundRepository): Promise<ConfirmedDestination["project_id"] | null> {
  const found = (await projectsWithMain(api, repository.name)).filter(({ project_id }) => asked.project === undefined || project_id === asked.project);
  if (found.length > 1) throw new DevelopmentError(`${repository.name} をメインに持つプロジェクトが複数ある（${found.map(({ project_id, name }) => `${name}: ${project_id}`).join("、")}）。本人に選んでもらい、--project <プロジェクトの ID> を付けて、もう一度実行する`);
  return found[0]?.project_id ?? null;
}

async function observeProject(flow: Flow, seen: Seen): Promise<Seen> {
  const repository = seen.repository!;
  const project_id = seen.record.project_id ?? (await chosenProject(flow, repository));
  if (project_id === null) return seen;
  const record = seen.record.project_id === undefined ? await saveRecord(flow, seen.record, { project_id }) : seen.record;
  const destination = await destinationOf(flow.api, project_id, repository.name);
  return learned(seen, { project: destination === null ? "missing" : "ready" }, { record, destination });
}

async function observeConfirmation(flow: Flow, seen: Seen): Promise<Seen> {
  const record = await confirmedRecord(flow, seen);
  return record === null ? seen : learned(seen, { confirmed: true }, { record });
}

async function observeMachine(flow: Flow, seen: Seen): Promise<Seen> {
  const machineId = await machineOf(flow, seen.record);
  const machines = await machinesOf(flow.api);
  const machine = machines.find(({ machine_id }) => machine_id === machineId);
  if (machine === undefined) throw new DevelopmentError(`${machineId} の PC が無い。--machine <PC の ID> で、今ある PC を選ぶ`);
  return learned(seen, { machine_ready: machine.enabled_team_ids?.includes(seen.destination!.team.team_id) ?? true }, { machineId, machineIds: machines.map(({ machine_id }) => machine_id) });
}

async function observeDocuments({ gh }: Flow, seen: Seen): Promise<Seen> {
  const { record, repository } = seen;
  // オンボーディングには、渡す文書が無い
  if (isOnboarding(record)) return learned(seen, { documents: "settled" });
  if (record.documents === undefined) return seen;
  const documents = await enteredState(gh, repository!.name, record.documents);
  return learned(seen, { documents: documents === "settled" ? "settled" : "open" }, { closedDocuments: documents === "closed" });
}

async function observeNdf(flow: Flow, seen: Seen): Promise<Seen> {
  const { gh, api } = flow;
  const { record, repository, tree, machineIds } = seen;
  const ndf = await readNdfPull({ gh, api, machineIds, repository: repository!.name }, tree!, record.ndf_pull);
  const isFound = "number" in ndf && ndf.number !== undefined && record.ndf_pull === undefined;
  return learned(seen, { ndf: ndf.state === "failed" ? "missing" : ndf.state }, { record: isFound ? await saveRecord(flow, record, { ndf_pull: ndf.number }) : record, ndf });
}

/** 読む順。isSettled は、その段が済んでいて、後の段を読んでよいか */
const STAGES: readonly { readonly read: (flow: Flow, seen: Seen) => Promise<Seen>; readonly isSettled: (seen: Seen) => boolean }[] = [
  { read: observeRepository, isSettled: ({ tree }) => tree !== null },
  { read: observeProject, isSettled: ({ destination }) => destination !== null },
  { read: observeConfirmation, isSettled: ({ now }) => now.confirmed },
  { read: observeMachine, isSettled: ({ now }) => now.machine_ready },
  { read: observeDocuments, isSettled: ({ now }) => now.documents === "settled" },
  { read: observeNdf, isSettled: ({ now }) => now.ndf === "settled" },
];

/** 今の状態を段の順に読み、済んでいない段で止まる */
export async function observe(flow: Flow): Promise<Seen> {
  const { store, asked: { folder } } = flow;
  const records = await store.latest();
  const record = await records.read(folder);
  if (record === null) throw new DevelopmentError(`${folder} の移行の記録が ndf-home に無い。先に development start で作る`);
  const handed = handedOf(await records.files(folder));
  let seen: Seen = { record, records, now: { ...NOT_REACHED, issue_files: handed.issues }, repository: null, tree: null, handed, destination: null, machineId: null, machineIds: [], closedDocuments: false, ndf: null };
  if (isHandedOver(record)) return learned(seen, { session_failed: (await sessionNow(flow, record)).state === "failed" });
  for (const { read, isSettled } of STAGES) {
    seen = await read(flow, seen);
    if (!isSettled(seen)) break;
  }
  return seen;
}
