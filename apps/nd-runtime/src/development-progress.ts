import { developmentProgressCard, type DevelopmentProgressCard, type DevelopmentProgressLink, type DevelopmentProgressRow, type DevelopmentProgressState } from "@nd-factory/contracts/development/progress";
import type { DevelopmentRecord } from "@nd-factory/contracts/development/record";
import type { SessionContainerState } from "@nd-factory/contracts/rows/local";
import type { Clock } from "@nd-factory/core/clock";
import { isHandedOver, isNdfForPerson } from "@nd-factory/core/development/next-step";
import type { CommandRunner } from "./command.ts";
import { type Api, pagesOf } from "./development-api.ts";
import { type Handed, handedOf } from "./development-content.ts";
import { type Destination, destinationOf, machinesOf, projectsWithMain, sessionsOf, usableConfirmationsOf } from "./development-destination.ts";
import { enteredState, ownPaths } from "./development-documents.ts";
import { DevelopmentError, pullUrl } from "./development-github.ts";
import { mergeableByAi, readNdfPull } from "./development-ndf.ts";
import { isHandedBefore, isOnboarding, issueNumber, madeUrls } from "./development-next.ts";
import type { RecordStore } from "./development-records.ts";
import { contentsIn, findRepository, type FoundRepository, readTree, type RepositoryTree } from "./development-repository.ts";

// 進みのカードの 7 行を、移行の記録・GitHub・API の今の状態から組む（docs/nd-factory/detail/development-start.md の「進みのカード」）。
// 読むだけで、記録も外も変えない。読めなかったものは「無い」とせずに投げる

type Deps = { readonly gh: CommandRunner; readonly api: Api; readonly store: RecordStore; readonly clock: Clock };
type Now = Omit<DevelopmentProgressRow, "kind">;
/** 行を組むのに使う、記録と、リポジトリとプロジェクトの今の状態。見つからなければ null */
type Facts = {
  readonly record: DevelopmentRecord;
  readonly handed: Handed;
  readonly repository: FoundRepository | null;
  readonly tree: RepositoryTree | null;
  readonly destination: Destination | null;
};

const now = (state: DevelopmentProgressState, ...links: readonly DevelopmentProgressLink[]): Now => ({ state, links: [...links] });
const github = (path: string, text: string): DevelopmentProgressLink => ({ to: "github", url: `https://github.com/${path}`, text });
const pullLink = (repository: string, number: number): DevelopmentProgressLink => ({ to: "github", url: pullUrl(repository, number), text: `#${number}` });
const projectLink = ({ project_id, name }: Destination["project"]): DevelopmentProgressLink => ({ to: "project", project_id, text: name });

function repositoryNow({ record, repository, tree }: Facts): Now {
  if (record.repository === undefined) return now("not_started");
  if (repository !== null) return now(tree === null ? "working" : "done", github(repository.name, repository.name));
  return now(record.repository.id === undefined ? "working" : "missing");
}

/** プロジェクトの行と、渡す先。まだ記録していないものは、リポジトリから探す */
async function projectNow(api: Api, record: DevelopmentRecord, name: string | undefined): Promise<{ readonly row: Now; readonly destination: Destination | null }> {
  if (name === undefined) return { row: now("not_started"), destination: null };
  const found = record.project_id === undefined ? await projectsWithMain(api, name) : [];
  if (found.length > 1) return { row: now("choose_project", ...found.map(projectLink)), destination: null };
  const id = record.project_id ?? found[0]?.project_id;
  if (id === undefined) return { row: now("create_project"), destination: null };
  const destination = await destinationOf(api, id, name);
  return { row: destination === null ? now("missing") : now("done", projectLink(destination.project)), destination };
}

/** 今の中身を渡してよいと、本人が確かめたか。current は、記録にある印が今も使えるか（偽なら、次の実行が新しい版で入れ直す） */
async function confirmedNow(api: Api, { record, handed, repository, destination }: Facts): Promise<{ readonly any: boolean; readonly current: boolean }> {
  if (isHandedOver(record) || isHandedBefore(record)) return { any: true, current: true };
  if (repository === null || destination === null) return { any: false, current: false };
  const ids = await usableConfirmationsOf(api, record, handed, destination, repository);
  return { any: ids.length > 0, current: record.confirmed !== undefined && ids.includes(record.confirmed.confirmation_id) };
}

async function documentsNow(gh: CommandRunner, { record, repository, destination }: Facts, confirmed: { readonly any: boolean; readonly current: boolean }): Promise<Now> {
  if (isOnboarding(record)) return now("not_needed");
  const { documents } = record;
  const name = repository?.name ?? record.repository?.name;
  const folder = documents === undefined || name === undefined ? [] : [github(`${name}/tree/HEAD/${documents.folder}`, `${documents.folder}/`)];
  if (isHandedOver(record)) return now("done", ...folder);
  if (repository === null || destination === null) return now("not_started");
  if (!confirmed.any) return now("confirm");
  if (documents === undefined || !confirmed.current) return now("working");
  const entered = await enteredState(gh, repository.name, documents);
  if (entered === "settled" || !("pull" in documents)) return now("done", ...folder);
  return now(entered === "open" ? "merge" : "reopen", pullLink(repository.name, documents.pull));
}

async function ndfNow({ gh, api }: Deps, { record, handed, repository, tree, destination }: Facts): Promise<Now> {
  if (repository === null || tree === null) return now(isHandedOver(record) ? "done" : "not_started");
  const { name } = repository;
  const recorded = record.ndf_pull === undefined ? [] : [pullLink(name, record.ndf_pull)];
  if ([...tree.files.keys()].some((path) => path.startsWith(".ndf/"))) return now("done", github(`${name}/tree/HEAD/.ndf`, ".ndf/"));
  if (isHandedOver(record)) return now("done", ...recorded);
  if (destination === null) return now("not_started");
  const ndf = await readNdfPull({ gh, api, machineIds: (await machinesOf(api)).map(({ machine_id }) => machine_id), repository: name }, tree, record.ndf_pull);
  switch (ndf.state) {
    case "missing":
      return now("working");
    case "failed":
      return now("failed");
    case "settled":
      return now("done", ...(ndf.number === undefined ? [] : [pullLink(name, ndf.number)]));
    case "open": {
      const own = record.documents === undefined ? undefined : ownPaths(tree, record.documents.folder, handed.documents);
      const isForPerson = isNdfForPerson(contentsIn(tree, own)) || typeof (await mergeableByAi(gh, name, ndf)) !== "string";
      return now(isForPerson ? "merge" : "working", pullLink(name, ndf.number));
    }
  }
}

/** isReady は、文書と `.ndf/` が済んだか */
function issuesNow({ record, handed, destination }: Facts, isConfirmed: boolean, isReady: boolean): Now {
  const links = madeUrls(record.issues).map((url): DevelopmentProgressLink => ({ to: "github", url, text: `#${issueNumber(url)}` }));
  const isMade = (path: string): boolean => record.issues.some(({ file, url }) => file === path && url !== undefined);
  if (isHandedOver(record) || (handed.issues.length > 0 && handed.issues.every(isMade))) return now("done", ...links);
  // オンボーディングには文書の行が無いので、本人の確かめをここに出す
  if (isOnboarding(record) && destination !== null && !isConfirmed) return now("begin", ...links);
  return now(isReady || links.length > 0 ? "working" : "not_started", ...links);
}

const SESSION_STATES = {
  preparing: "starting",
  resuming: "starting",
  unpausing: "starting",
  running: "running",
  stopping: "running",
  pausing: "running",
  stopped: "stopped",
  paused: "stopped",
  moved: "stopped",
  failed: "failed",
  deleting: "deleted",
} as const satisfies Record<SessionContainerState, DevelopmentProgressState>;

/** Issue が 1 件でも流れ始めたら「開発が始まった」とする */
async function planNow(api: Api, target: Pick<Extract<DevelopmentProgressLink, { to: "session" }>, "machine_id" | "session_id">, link: DevelopmentProgressLink): Promise<Now> {
  const [row] = await pagesOf("計画を読めない", async () => await api.call("session_queues.list", [target]));
  if (row === undefined) return now("unread", link);
  const { items, runs, unread } = row.queue;
  if (runs.some(({ result }) => result !== "queued") || items.some(({ result }) => result === "running")) return now("started", link);
  if (items.length > 0 || runs.length > 0) return now("planned", link);
  return now(unread === true ? "unread" : "not_started", link);
}

async function sessionNow(api: Api, { session }: DevelopmentRecord, isReady: boolean): Promise<{ readonly session: Now; readonly plan: Now }> {
  if (session?.session_id === undefined) return { session: now(session !== undefined || isReady ? "working" : "not_started"), plan: now("not_started") };
  const rows = (await sessionsOf(api)).filter(({ session_id }) => session_id === session.session_id);
  // 別の PC へ移すと、元の PC にも行が残る
  const row = rows.find(({ state }) => state !== "moved") ?? rows[0];
  if (row === undefined) return { session: now("deleted"), plan: now("not_started") };
  const target = { machine_id: row.machine_id, session_id: row.session_id };
  const link: DevelopmentProgressLink = { to: "session", ...target, text: row.name ?? row.repository };
  return { session: now(SESSION_STATES[row.state], link), plan: await planNow(api, target, link) };
}

/** 記録のフォルダの、進みのカード */
export async function developmentProgress(folder: string, deps: Deps): Promise<DevelopmentProgressCard> {
  const { gh, api, store, clock } = deps;
  const records = await store.latest();
  const record = await records.read(folder);
  if (record === null) throw new DevelopmentError(`${folder} の移行の記録が ndf-home に無い。先に development start で作る`);
  const handed = handedOf(await records.files(folder));
  const repository = record.repository?.id === undefined ? null : await findRepository(gh, `repositories/${record.repository.id}`);
  const tree = repository === null ? null : await readTree(gh, repository.name);
  // リポジトリが見つからなくても、記録したプロジェクトは名前で確かめる
  const project = await projectNow(api, record, tree === null && record.project_id === undefined ? undefined : (repository?.name ?? record.repository?.name));
  const facts: Facts = { record, handed, repository, tree, destination: project.destination };
  const confirmed = await confirmedNow(api, facts);
  const [documents, ndf] = await Promise.all([documentsNow(gh, facts, confirmed), ndfNow(deps, facts)]);
  const isReady = confirmed.any && ndf.state === "done" && (documents.state === "done" || documents.state === "not_needed");
  const issues = issuesNow(facts, confirmed.any, isReady);
  const { session, plan } = await sessionNow(api, record, isReady && issues.state === "done");
  const rows = { repository: repositoryNow(facts), project: project.row, documents, ndf, issues, session, plan } satisfies Record<DevelopmentProgressRow["kind"], Now>;
  return developmentProgressCard.parse({ card: "development_progress", at: clock.iso(), rows: Object.entries(rows).map(([kind, row]) => ({ kind, ...row })) });
}
