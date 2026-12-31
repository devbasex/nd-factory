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
async function confirmedRecord(flow: Flow, record: DevelopmentRecord, records: Records, handed: Handed, destination: Destination, repository: FoundRepository): Promise<DevelopmentRecord | null> {
  const { api, store, out, asked: { folder } } = flow;
  if (isHandedBefore(record)) return record;
  const ids = await usableConfirmationsOf(api, record, handed, destination, repository);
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

export async function observe(flow: Flow): Promise<Seen> {
  const { gh, api, store, asked } = flow;
  const { folder } = asked;
  const records = await store.latest();
  let record = await records.read(folder);
  if (record === null) throw new DevelopmentError(`${folder} の移行の記録が ndf-home に無い。先に development start で作る`);
  const handed = handedOf(await records.files(folder));
  let seen: Seen = { record, records, now: { ...NOT_REACHED, issue_files: handed.issues }, repository: null, tree: null, handed, destination: null, machineId: null, closedDocuments: false, ndf: null };
  const learn = (more: Omit<Partial<Seen>, "now">, now: Partial<DevelopmentNow> = {}): Seen => (seen = { ...seen, ...more, now: { ...seen.now, ...now } });

  if (isHandedOver(record)) return learn({}, { session_failed: (await sessionNow(flow, record)).state === "failed" });
  if (record.repository?.id === undefined) return seen;
  const repository = await findRepository(gh, `repositories/${record.repository.id}`);
  if (repository === null) return seen;
  const tree = await readTree(gh, repository.name);
  const own = tree === null || record.documents === undefined ? undefined : ownPaths(tree, record.documents.folder, handed.documents);
  learn({ repository, tree }, { repository: contentsIn(tree, own) });
  if (tree === null) return seen;

  if (record.project_id === undefined) {
    const found = (await projectsWithMain(api, repository.name)).filter(({ project_id }) => asked.project === undefined || project_id === asked.project);
    if (found.length > 1) throw new DevelopmentError(`${repository.name} をメインに持つプロジェクトが複数ある（${found.map(({ project_id, name }) => `${name}: ${project_id}`).join("、")}）。本人に選んでもらい、--project <プロジェクトの ID> を付けて、もう一度実行する`);
    const [project] = found;
    if (project === undefined) return seen;
    record = await saveRecord(flow, record, { project_id: project.project_id });
    learn({ record });
  }
  const destination = await destinationOf(api, record.project_id!, repository.name);
  if (destination === null) return seen;
  learn({ destination }, { project: "ready" });

  const confirmed = await confirmedRecord(flow, record, records, handed, destination, repository);
  if (confirmed === null) return seen;
  record = confirmed;
  learn({ record }, { confirmed: true });

  const machineId = await machineOf(flow, record);
  const machines = await machinesOf(api);
  const machine = machines.find(({ machine_id }) => machine_id === machineId);
  if (machine === undefined) throw new DevelopmentError(`${machineId} の PC が無い。--machine <PC の ID> で、今ある PC を選ぶ`);
  learn({ machineId }, { machine_ready: machine.enabled_team_ids?.includes(destination.team.team_id) ?? true });
  if (!seen.now.machine_ready) return seen;

  // オンボーディングには、渡す文書が無い
  if (isOnboarding(record)) learn({}, { documents: "settled" });
  else {
    if (record.documents === undefined) return seen;
    const documents = await enteredState(gh, repository.name, record.documents);
    learn({ closedDocuments: documents === "closed" }, { documents: documents === "settled" ? "settled" : "open" });
    if (documents !== "settled") return seen;
  }

  const ndf = await readNdfPull({ gh, api, machineIds: machines.map(({ machine_id }) => machine_id), repository: repository.name }, tree, record.ndf_pull);
  if ("number" in ndf && ndf.number !== undefined && record.ndf_pull === undefined) record = await saveRecord(flow, record, { ndf_pull: ndf.number });
  return learn({ record, ndf }, { ndf: ndf.state === "failed" ? "missing" : ndf.state });
}
