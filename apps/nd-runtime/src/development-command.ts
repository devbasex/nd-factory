import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { DEVELOPMENT_ORIGINS, type DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { sessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { isHandedOver } from "@nd-factory/core/development/next-step";
import { newIdempotencyKey, parseId } from "@nd-factory/core/ids";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { apiOf, SECRETS_DIR } from "./development-api.ts";
import { takenRepositories } from "./development-destination.ts";
import { DevelopmentError } from "./development-github.ts";
import { advanceDevelopment } from "./development-next.ts";
import { developmentProgress } from "./development-progress.ts";
import { createRecordStore, type FiledRecord, type RecordStore, replaceRecord } from "./development-records.ts";
import { settleRepository } from "./development-repository.ts";
import type { Io } from "./io.ts";
import { readSessionNumbers } from "./session-numbers.ts";
import { clonePathOf, inMissionSession, readSessionProject } from "./session-project.ts";

// 開発への移行を、ミッションのセッションの AI が進める口（issues/3476/design.md の「構成要素」）。
// 会話の案内と手順書は、トグル development_start が On のときだけ出る。オンボーディングも同じ部品を使うので、コマンド自体は絞らない

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const USAGE = "development start <短い名前> [--theme <テーマの ID>] [--from conversation|onboarding|add_project] [--new] | repository <フォルダ> [<持ち主>/<名前>] | next <フォルダ> [--project <プロジェクトの ID>] [--machine <PC の ID>] | progress <フォルダ> の形で実行してください（短い名前は英小文字・数字・ハイフンの 50 文字まで。フォルダは start が出す）";

const SHORT_NAME = /^(?=.{1,50}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** ndf-home のリポジトリの名前と、その clone の場所。hasSecrets は、このセッションにシークレットを渡しているか、session はこのセッションの番号 */
type Home = { readonly repository: string; readonly dir: string; readonly hasSecrets: boolean; readonly session: number | null };
type CommandIo = Pick<Io, "out" | "err" | "env">;
/** 外へ頼む口。テストは偽のものを渡す */
export type DevelopmentDeps = { readonly gh?: CommandRunner; readonly home?: () => Promise<Home>; readonly doFetch?: typeof fetch; readonly clock?: Clock; readonly sleep?: (ms: number) => Promise<void> };
export type Call = { readonly io: CommandIo; readonly gh: CommandRunner; readonly clock: Clock; readonly home: Home; readonly store: RecordStore; readonly secrets: string; readonly doFetch: typeof fetch; readonly sleep: (ms: number) => Promise<void> };

/** ミッションのセッションでだけ動かす。ほかの clone へ記録を push すると、相談があったことがチームに見える */
async function missionHome(): Promise<Home> {
  const project = (await inMissionSession()) ? await readSessionProject() : null;
  const repository = project?.repositories.find(({ primary }) => primary)?.github_repo;
  if (repository === undefined) throw new DevelopmentError("development は、ミッションのセッションのコンテナの中で実行する。始まったばかりなら、少し待ってからもう一度実行する");
  return { repository, dir: clonePathOf(repository), hasSecrets: (project?.secrets.length ?? 0) > 0, session: (await readSessionNumbers())?.short_id ?? null };
}

type Start = { readonly name: string; readonly theme: string | null; readonly from: DevelopmentRecord["from"]; readonly another: boolean };

/** 新しい記録を作る。同じテーマに始め終えていない記録があれば、作らずにそれを出す */
async function startOf({ name, theme, from, another }: Start, { io, clock, store }: Call): Promise<void> {
  const made: FiledRecord = { folder: `${clock.iso().slice(0, 10)}-${name}`, record: { key: newIdempotencyKey(clock), theme, from, issues: [] } };
  const result = await store.update(async (records) => {
    const folders = await records.folders();
    for (const folder of theme === null || another ? [] : folders) {
      const record = await records.read(folder);
      if (record !== null && record.theme === theme && !isHandedOver(record)) return { write: null, result: { state: "unfinished", folder, record } };
    }
    if (folders.includes(made.folder)) throw new DevelopmentError(`${made.folder} はもうある。続きなら development repository ${made.folder} を、別のものなら別の短い名前を使う`);
    return { write: made, result: { state: "started", ...made } };
  });
  io.out(JSON.stringify(result));
}

/** 使うリポジトリの今の状態を出すか、1 つに決める */
async function repositoryOf(folder: string, wanted: string | undefined, { io, gh, home, store, secrets, doFetch }: Call): Promise<void> {
  const found = await (await store.latest()).read(folder);
  if (found === null) throw new DevelopmentError(`${folder} の移行の記録が ndf-home に無い。先に development start で作る`);
  let record = found;
  const save = async (repository: DevelopmentRecord["repository"]): Promise<void> => {
    const next = { ...record, repository };
    await replaceRecord(store, { folder, record }, next);
    record = next;
  };
  io.out(JSON.stringify(await settleRepository(found.repository, wanted, { gh, home: home.repository, taken: async () => await takenRepositories(await apiOf(secrets, doFetch)), save })));
}

/** このセッションに渡した、登録済みのシークレットの値。渡しているのに読めなければ、無いとはみなさずに投げる */
async function secretValues(root: string, { hasSecrets }: Home): Promise<string[]> {
  try {
    return sessionSecrets.parse(JSON.parse(await readFile(join(root, "secrets.json"), "utf8"))).map(({ value }) => value);
  } catch (error) {
    if (!hasSecrets && error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    // 元の誤りは値を含みうるので、付けない
    throw new DevelopmentError("登録済みのシークレットの値を読めないので、渡す文書を検査できない。少し待ってから、同じコマンドをもう一度実行する");
  }
}

/** 人の操作を待つ所まで進める */
export async function nextOf(folder: string, given: Pick<Parameters<typeof advanceDevelopment>[0], "project" | "machine">, { io, gh, clock, home, store, secrets, doFetch, sleep }: Call): ReturnType<typeof advanceDevelopment> {
  return await advanceDevelopment({ folder, ...given }, {
    gh,
    api: await apiOf(secrets, doFetch),
    session: { secrets, doFetch },
    store,
    clock,
    mission: { home: home.repository, session: home.session, secrets: async () => await secretValues(secrets, home) },
    sleep,
    out: (value) => io.out(JSON.stringify(value)),
  });
}

/** 進みのカードを出す。何も書かない */
async function progressOf(folder: string, { io, gh, clock, store, secrets, doFetch }: Call): Promise<void> {
  io.out(JSON.stringify(await developmentProgress(folder, { gh, api: await apiOf(secrets, doFetch), store, clock })));
}

function startIn(name: string, given: { readonly theme?: string | undefined; readonly from: string; readonly new: boolean }): Start | null {
  const from = DEVELOPMENT_ORIGINS.find((origin) => origin === given.from);
  const theme = given.theme === undefined ? null : parseId("thm", given.theme);
  if (from === undefined || !SHORT_NAME.test(name) || (given.theme !== undefined && theme === null)) return null;
  return { name, theme, from, another: given.new };
}

/** 引数の形が違えば null */
function parse(argv: readonly string[]): ((call: Call) => Promise<void>) | null {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: { theme: { type: "string" }, from: { type: "string", default: "conversation" }, new: { type: "boolean", default: false }, project: { type: "string" }, machine: { type: "string" } }, allowPositionals: true });
  } catch {
    return null;
  }
  const [command, target, wanted, ...rest] = parsed.positionals;
  if (target === undefined || rest.length > 0) return null;
  if (command === "repository") return async (call) => await repositoryOf(target, wanted, call);
  if (command === "progress") return wanted === undefined ? async (call) => await progressOf(target, call) : null;
  if (command === "next") {
    const { project: givenProject, machine: givenMachine } = parsed.values;
    const project = givenProject === undefined ? undefined : parseId("prj", givenProject);
    const machine = givenMachine === undefined ? undefined : parseId("mch", givenMachine);
    return wanted !== undefined || project === null || machine === null ? null : async (call) => void (await nextOf(target, { project, machine }, call));
  }
  const start = command === "start" && wanted === undefined ? startIn(target, parsed.values) : null;
  return start === null ? null : async (call) => await startOf(start, call);
}

/** ミッションのセッションで、外へ頼む口をそろえる */
export async function callOf(io: CommandIo, deps: DevelopmentDeps): Promise<Call> {
  const home = await (deps.home ?? missionHome)();
  return {
    io,
    gh: deps.gh ?? createCommandRunner("gh"),
    clock: deps.clock ?? createClock(),
    home,
    store: createRecordStore(home.dir, io.env),
    secrets: io.env["ND_SECRETS"] ?? SECRETS_DIR,
    // eslint-disable-next-line no-restricted-globals -- 1 回だけ送り、再送しない。頼み直すかは、次にこのコマンドを実行したときに決める
    doFetch: deps.doFetch ?? fetch,
    sleep: deps.sleep ?? delay,
  };
}

/** `development` のコマンド。進められなければ、理由を出して 1 で終わる */
export async function developmentCommand(argv: readonly string[], io: CommandIo, deps: DevelopmentDeps = {}): Promise<number> {
  const running = parse(argv);
  if (running === null) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  try {
    await running(await callOf(io, deps));
    return 0;
  } catch (error) {
    if (!(error instanceof DevelopmentError)) throw error;
    io.err(error.message);
    return EXIT_FAILURE;
  }
}
