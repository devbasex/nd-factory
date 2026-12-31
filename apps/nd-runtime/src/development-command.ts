import { parseArgs } from "node:util";
import { DEVELOPMENT_ORIGINS, type DevelopmentRecord } from "@nd-factory/contracts/development/record";
import { type Clock, createClock } from "@nd-factory/core/clock";
import { isHandedOver } from "@nd-factory/core/development/next-step";
import { newIdempotencyKey, parseId } from "@nd-factory/core/ids";
import { type CommandRunner, createCommandRunner } from "./command.ts";
import { DevelopmentError } from "./development-github.ts";
import { createRecordStore, type FiledRecord, type RecordStore, replaceRecord } from "./development-records.ts";
import { settleRepository } from "./development-repository.ts";
import type { Io } from "./io.ts";
import { clonePathOf, inMissionSession, readSessionProject } from "./session-project.ts";

// 開発への移行を、ミッションのセッションの AI が進める口（issues/3476/design.md の「構成要素」）。
// 通して使えるまでは、会話の案内にも main.ts の使い方にも載せない。載せるときは、トグル development_start で絞る

const EXIT_FAILURE = 1;
const EXIT_USAGE = 2;

const USAGE = "development start <短い名前> [--theme <テーマの ID>] [--from conversation|onboarding|add_project] [--new] | repository <フォルダ> [<持ち主>/<名前>] の形で実行してください（短い名前は英小文字・数字・ハイフンの 50 文字まで。フォルダは start が出す）";

const SHORT_NAME = /^(?=.{1,50}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** ndf-home のリポジトリの名前と、その clone の場所 */
type Home = { readonly repository: string; readonly dir: string };
type CommandIo = Pick<Io, "out" | "err" | "env">;
/** 外へ頼む口。テストは偽のものを渡す */
type DevelopmentDeps = { readonly gh?: CommandRunner; readonly home?: () => Promise<Home> };
type Call = { readonly io: CommandIo; readonly gh: CommandRunner; readonly clock: Clock; readonly home: Home; readonly store: RecordStore };

/** ミッションのセッションでだけ動かす。ほかの clone へ記録を push すると、相談があったことがチームに見える */
async function missionHome(): Promise<Home> {
  const project = (await inMissionSession()) ? await readSessionProject() : null;
  const repository = project?.repositories.find(({ primary }) => primary)?.github_repo;
  if (repository === undefined) throw new DevelopmentError("development は、ミッションのセッションのコンテナの中で実行する。始まったばかりなら、少し待ってからもう一度実行する");
  return { repository, dir: clonePathOf(repository) };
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
async function repositoryOf(folder: string, wanted: string | undefined, { io, gh, home, store }: Call): Promise<void> {
  const found = await (await store.latest()).read(folder);
  if (found === null) throw new DevelopmentError(`${folder} の移行の記録が ndf-home に無い。先に development start で作る`);
  let record = found;
  const save = async (repository: DevelopmentRecord["repository"]): Promise<void> => {
    const next = { ...record, repository };
    await replaceRecord(store, { folder, record }, next);
    record = next;
  };
  io.out(JSON.stringify(await settleRepository(found.repository, wanted, { gh, home: home.repository, save })));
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
    parsed = parseArgs({ args: [...argv], options: { theme: { type: "string" }, from: { type: "string", default: "conversation" }, new: { type: "boolean", default: false } }, allowPositionals: true });
  } catch {
    return null;
  }
  const [command, target, wanted, ...rest] = parsed.positionals;
  if (target === undefined || rest.length > 0) return null;
  if (command === "repository") return async (call) => await repositoryOf(target, wanted, call);
  const start = command === "start" && wanted === undefined ? startIn(target, parsed.values) : null;
  return start === null ? null : async (call) => await startOf(start, call);
}

/** `development` のコマンド。進められなければ、理由を出して 1 で終わる */
export async function developmentCommand(argv: readonly string[], io: CommandIo, deps: DevelopmentDeps = {}): Promise<number> {
  const running = parse(argv);
  if (running === null) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  try {
    const home = await (deps.home ?? missionHome)();
    await running({ io, gh: deps.gh ?? createCommandRunner("gh"), clock: createClock(), home, store: createRecordStore(home.dir, io.env) });
    return 0;
  } catch (error) {
    if (!(error instanceof DevelopmentError)) throw error;
    io.err(error.message);
    return EXIT_FAILURE;
  }
}
