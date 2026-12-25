import { spawn } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { appendFile, chmod, copyFile, lstat, mkdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { type Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdDecompress } from "node:zlib";
import { CARRY_MANIFEST_ENTRY, CARRY_PARTS, type CarryFile, carryFileEntry, type CarryManifest, carryManifest, carryOmitted } from "@nd-factory/contracts/session-carry";
import { z } from "zod";
import { createCommandRunner } from "./command.ts";
import { CARRY_HOME, CARRY_RELAY, carryFacts, inParallel, installedNdf, sha256Of } from "./session-carry.ts";
import { CARRY_REFUSALS, carryGitEnv, CarryRefused, isWithin } from "./session-carry-git.ts";
import { restoreRepository } from "./session-carry-restore-git.ts";
import { readTextOrNull } from "./state.ts";

// 受け取った再開用のコピーを、移す先の作業場所へ戻す処理（docs/nd-factory/session-move.md の「移した先での戻し方」）。コンテナの中で動き、復号した中身を標準入力で受ける。
// 復号してここへ流すのは session-carry-open.ts。宛先の公開鍵は秘密でないので、開けたことは元の PC が作った証しにならない。
// 一覧と中身をすべて確かめ終えるまで、一時の置き場の外へは何も書かない。ファイルの名前と中身を、投げる誤りの文に出さない

/** 受け取る分と、その復号した後の大きさ。事実は API から受けた値で、一覧と照らす */
const restoreRequest = z.strictObject({ part: z.enum(CARRY_PARTS), bytes: z.int().min(1), facts: carryFacts });
export type CarryRestoreRequest = z.infer<typeof restoreRequest>;

const restored = z.strictObject({
  /** 途中だった `ndf run`。continue は記録を読み戻したので続く、restart は読み戻せず始め直しが要る、none は記録を運んでいない */
  runs: z.enum(["continue", "restart", "none"]),
  /** 衝突の解消や rebase の途中だった worktree（`/work` からのパス）。途中の操作は引き継いでいない */
  interrupted: z.array(z.string()),
  /** 移した先に違う中身が既にあり、置かなかったファイルとリンクの数（後の分だけ） */
  kept: z.int().min(0),
  /** この分で引き継がなかったもの。名前に仕事の中身が出るので、ログにも API への要求にも出さない */
  omitted: z.array(carryOmitted),
});
export type CarryRestored = z.infer<typeof restored>;
/** `session-carry-restore` の答え。戻せなければ、理由の種類だけ */
export const carryRestoreReply = z.union([restored, z.strictObject({ refused: z.enum(CARRY_REFUSALS) })]);

export type CarryRestoreOptions = {
  readonly request: CarryRestoreRequest;
  /** 作業場所（`/work`） */
  readonly work: string;
  /** 会話ログと画像の置き場（`/nd-relay/<セッションの ID>`） */
  readonly relay: string;
  /** NDF のコマンド。省くと、作業場所にインストールしてあるもの（無ければ PATH の `ndf`） */
  readonly ndf?: string;
};

/** 会話への案内（session.sh の moved_guide）が読む、戻したことの記録と、まだ済んでいないことの印。`/work` からのパス */
const CARRIED_FILE = ".nd/carried.json";
export const CARRY_REST_MARK = ".nd/carry-rest";
const CARRY_DEPS_MARK = ".nd/carry-deps";
/** 停止で止めた、続けるはずの実行の番号（session.sh）。スロットの空きを待っていた実行（runs-queued）は、まだ始めていないので再開が待ちに戻す */
const TO_CONTINUE = [".nd/runs-to-continue", ".nd/runs-stopping"];
/** 続けられない実行の記録（session.sh）。session-queues.ts が読んで、進捗に出す */
const NOT_CONTINUED = ".nd/runs-interrupted";
const RESTART_TEXT = "別の PC から移したときに、途中の記録を戻せませんでした。始め直しが必要です";
const IMPORT_MS = 10 * 60_000;
/** 止めた実行の記録の 1 行。repo は clone の場所で、無い行（前の版が残したもの）は主リポジトリのもの */
const stoppedRun = z.looseObject({ name: z.string().regex(/^#[1-9]\d*$/), repo: z.string().optional() });
/** JSON でない行は null */
const parseLine = (line: string): unknown => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};
const invalid = (message: string): CarryRefused => new CarryRefused("invalid", message);

/** 標準入力の中身を展開して `file` に書く。大きさが違えば断る */
async function receive(input: Readable, bytes: number, file: string): Promise<void> {
  let read = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      read += chunk.length;
      done(null, chunk);
    },
  });
  await pipeline(input, count, createZstdDecompress(), createWriteStream(file, { mode: 0o600 })).catch((error: NodeJS.ErrnoException) => {
    throw error.code === "ENOSPC" ? error : invalid("コピーを展開できない");
  });
  if (read !== bytes) throw invalid("コピーを最後まで受け取っていない");
}

/** tar から、名指しした中身だけを取り出す。ほかの名前の中身は、どこにも置かない */
async function extract(stage: string, names: readonly string[]): Promise<void> {
  const list = join(stage, "names");
  await writeFile(list, names.map((name) => `${name}\n`).join(""));
  const tar = spawn("tar", ["--extract", `--file=${join(stage, "part.tar")}`, `--directory=${stage}`, "--no-same-owner", "--no-same-permissions", "--unlink-first", "--no-recursion", `--files-from=${list}`], { stdio: "ignore" });
  const code = await new Promise<number | null>((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", resolve);
  });
  if (code !== 0) throw invalid("コピーの中身を取り出せない");
}

/** 取り出したものが、ほかの所を指さない普通のファイルか */
async function isPlainFile(path: string): Promise<boolean> {
  const info = await lstat(path);
  return info.isFile() && info.nlink === 1;
}

/** 一覧と、すべてのファイルの大きさ・SHA-256 を確かめて、一覧を返す。中身は `stage` の `files/<番号>` に残る */
async function openPart(input: Readable, { part, bytes, facts }: CarryRestoreRequest, stage: string): Promise<CarryManifest> {
  await receive(input, bytes, join(stage, "part.tar"));
  await extract(stage, [CARRY_MANIFEST_ENTRY]);
  const list = join(stage, CARRY_MANIFEST_ENTRY);
  if (!(await isPlainFile(list))) throw invalid("一覧がファイルでない");
  const manifest = carryManifest.parse(JSON.parse(await readFile(list, "utf8")));
  const isSame = manifest.part === part && Object.entries(facts).every(([name, value]) => manifest[name as keyof typeof facts] === value);
  if (!isSame) throw invalid("別のコピーの中身である");
  await mkdir(join(stage, "files"));
  if (manifest.files.length > 0) await extract(stage, manifest.files.map((_, index) => carryFileEntry(index)));
  await rm(join(stage, "part.tar"));
  await inParallel([...manifest.files.entries()], async ([index, file]) => {
    const source = join(stage, carryFileEntry(index));
    if (!(await isPlainFile(source)) || (await lstat(source)).size !== file.bytes || (await sha256Of(source, file.bytes)) !== file.sha256) throw invalid("一覧と中身が合わない");
  });
  return manifest;
}

/** 一覧のパスを、実際に置く所に直す。途中にシンボリックリンクかファイルがある所へは置かない */
class Places {
  readonly #work: string;
  readonly #relay: string;
  readonly #checked = new Set<string>();

  constructor(work: string, relay: string) {
    this.#work = work;
    this.#relay = relay;
  }

  /** 置く所の絶対パス。上のフォルダーは作っておく */
  async prepare(path: string): Promise<string> {
    // 会話ログの置き場は、作業場所からは外を指すリンクに見えるので、実体へ直に置く
    const [name, inRelay] = Object.entries(CARRY_RELAY).find(([, folder]) => isWithin(path, folder)) ?? [];
    const root = name === undefined ? this.#work : this.#relay;
    const target = name === undefined || inRelay === undefined ? join(root, path) : join(root, name, path.slice(inRelay.length));
    const above: string[] = [];
    for (let folder = dirname(target); isWithin(folder, root) && folder !== root; folder = dirname(folder)) above.unshift(folder);
    for (const folder of above) {
      if (this.#checked.has(folder)) continue;
      await mkdir(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await lstat(folder)).isDirectory()) throw invalid("置く所の途中が、フォルダーでない");
      this.#checked.add(folder);
    }
    return target;
  }

  /** リンクをたどった先が、作業場所と会話ログの置き場の中か。先がまだ無ければ真 */
  async staysInside(link: string): Promise<boolean> {
    const at = await realpath(link).catch(() => null);
    return at === null || isWithin(at, this.#work) || isWithin(at, this.#relay);
  }
}

/** ほかの利用者（サイドカー）も読んでよいファイル。会話と NDF の状態は、持ち主だけが読める */
const isShared = ({ kind }: CarryFile): boolean => kind === "ndf" || kind === "outside";

/** 束と記録のほかのファイルと、リンクを置く。後の分は会話が動いてから置くので、既にあるものを変えない。置かなかった数を返す */
async function placeFiles(manifest: CarryManifest, stage: string, places: Places): Promise<number> {
  const isLate = manifest.part === "rest";
  let kept = 0;
  const placing = [...manifest.files.entries()].filter(([, { kind }]) => kind !== "git_bundle" && kind !== "run_record");
  for (const [index, file] of placing) {
    const source = join(stage, carryFileEntry(index));
    const target = await places.prepare(file.path);
    const now = await lstat(target).catch(() => null);
    if (isLate && now !== null) {
      if (!now.isFile() || now.size !== file.bytes || (await sha256Of(target, now.size)) !== file.sha256) kept += 1;
      continue;
    }
    // リンクが残っていても、その先へ書かないよう、消してから新しく作る
    await rm(target, { force: true });
    await copyFile(source, target, constants.COPYFILE_EXCL);
    await chmod(target, (isShared(file) ? 0o644 : 0o600) | (file.executable ? (isShared(file) ? 0o111 : 0o100) : 0));
    // 古い会話ログから外す順（session-carry.ts）は、更新した時刻で決まる
    const { mtime } = await lstat(source);
    await utimes(target, mtime, mtime);
  }
  const made: string[] = [];
  for (const { path, target: to } of manifest.links) {
    const link = await places.prepare(path);
    if (isLate && (await lstat(link).catch(() => null)) !== null) {
      if ((await readlink(link).catch(() => null)) !== to) kept += 1;
      continue;
    }
    await rm(link, { force: true });
    await symlink(to, link);
    made.push(link);
  }
  // 文字の上では中に留まっても、ほかのリンクをたどると外へ出ることがある
  const escaping = [];
  for (const link of made) if (!(await places.staysInside(link))) escaping.push(link);
  await Promise.all(escaping.map(async (link) => await rm(link)));
  if (escaping.length > 0) throw invalid("シンボリックリンクが /work の外を指す");
  return kept;
}

type First = Extract<CarryManifest, { part: "first" }>;

/** 耐久ワークフローの記録を、NDF の読み戻しの口で戻す。戻せなくても、ほかの中身は使えるので断らない */
async function importRecords({ files, repositories }: First, work: string, stage: string, command: string | undefined): Promise<CarryRestored["runs"]> {
  const index = files.findIndex(({ kind }) => kind === "run_record");
  if (index === -1) return "none";
  const [first] = repositories;
  if (first === undefined) return "restart";
  const env = { ...carryGitEnv(), HOME: join(work, CARRY_HOME) };
  const result = await createCommandRunner(command ?? (await installedNdf(work)), env)(["supervisor", "--import", join(stage, carryFileEntry(index))], { cwd: join(work, first.directory), timeoutMs: IMPORT_MS }).catch(() => null);
  return result?.code === 0 ? "continue" : "restart";
}

/** 記録を戻せず、続けるはずだった実行を「始め直しが要る」と残す。その実行の Issue の名前（`#<番号>`。サブリポジトリは `<フォルダ>#<番号>`）を返す。main は主リポジトリのフォルダ */
async function noteRestarts(places: Places, updated_at: string, main: string | undefined): Promise<string[]> {
  const files = await Promise.all(TO_CONTINUE.map(async (path) => await places.prepare(path)));
  const texts = await Promise.all(files.map(async (file) => (await readTextOrNull(file)) ?? ""));
  const runs = new Map(
    texts.flatMap((text) =>
      text.split("\n").flatMap((line) => {
        const run = stoppedRun.safeParse(parseLine(line)).data;
        if (run === undefined) return [];
        const sub = run.repo === undefined || basename(run.repo) === main ? undefined : run.repo;
        return [[`${sub === undefined ? "" : basename(sub)}${run.name}`, { name: run.name, ...(sub === undefined ? {} : { repo: sub }) }] as const];
      }),
    ),
  );
  await appendFile(await places.prepare(NOT_CONTINUED), [...runs.values()].map((run) => `${JSON.stringify({ ...run, updated_at, problem: RESTART_TEXT, restart: true })}\n`).join(""));
  await Promise.all(files.map(async (file) => await rm(file, { force: true })));
  return [...runs.keys()];
}

async function restore({ request, work: at, relay: relayAt, ndf }: CarryRestoreOptions, input: Readable, stage: string): Promise<CarryRestored> {
  const manifest = await openPart(input, request, stage);
  const work = await realpath(at);
  await mkdir(relayAt, { recursive: true });
  const places = new Places(work, await realpath(relayAt));
  if (manifest.part === "rest") {
    const kept = await placeFiles(manifest, stage, places);
    await rm(await places.prepare(CARRY_REST_MARK), { force: true });
    return { runs: "none", interrupted: [], kept, omitted: manifest.omitted };
  }

  const place = async (path: string): Promise<string> => {
    const target = await places.prepare(path);
    if ((await lstat(target).catch(() => null))?.isSymbolicLink() === true) throw invalid("リポジトリを置く所が、シンボリックリンクである");
    return target;
  };
  for (const [number, one] of manifest.repositories.entries()) {
    const bundle = one.bundle === null ? null : join(stage, carryFileEntry(manifest.files.findIndex(({ path }) => path === one.bundle)));
    await restoreRepository(one, { place, bundle, cloning: join(stage, `clone-${number}`) });
  }
  const kept = await placeFiles(manifest, stage, places);
  // 始める手順（session.sh の start）は、中継の記録が無いとき、ここにある会話を続ける
  const organizer = manifest.conversations.find(({ role }) => role === "organizer");
  if (organizer !== undefined) await writeFile(await places.prepare(".nd/conversation"), `${organizer.conversation_id}\n`);
  const runs = await importRecords(manifest, work, stage, ndf);
  const interrupted = manifest.repositories.flatMap(({ worktrees }) => worktrees.flatMap((one) => (one.interrupted ? [one.path] : [])));
  const restarts = runs === "restart" ? await noteRestarts(places, request.facts.created_at, manifest.repositories[0]?.directory) : [];
  await writeFile(await places.prepare(CARRIED_FILE), JSON.stringify({ restart: runs === "restart", runs: restarts, interrupted }));
  for (const mark of [CARRY_REST_MARK, CARRY_DEPS_MARK]) await writeFile(await places.prepare(mark), "");
  return { runs, interrupted, kept, omitted: manifest.omitted };
}

/** 復号した中身を `input` で受け、確かめてから作業場所へ戻す。戻せなければ、理由を `CarryRefused` で投げる。同じコピーでもう一度打てる */
export async function restoreSessionCarry(opts: CarryRestoreOptions, input: Readable): Promise<CarryRestored> {
  // clone を名前の付け替えだけで置けるよう、作業場所のボリュームに作る。前の回が途中で落ちて残したものは消す
  const stage = join(opts.work, ".nd", `carry-restore-${opts.request.part}`);
  try {
    await rm(stage, { recursive: true, force: true });
    await mkdir(dirname(stage), { recursive: true });
    await mkdir(stage, { mode: 0o700 });
    return await restore(opts, input, stage);
  } catch (error) {
    if (error instanceof CarryRefused) throw error;
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw invalid("一覧の形が決まりに合わない");
    // ファイルの読み書きの誤りは、文に名前が入りうるので種類だけを残す
    throw new CarryRefused("failed", `コピーを戻せない（${(error as NodeJS.ErrnoException).code ?? (error as Error).name}）`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/** コンテナの中で `session-carry-restore <受け取る分の JSON>` を行い、答え（`carryRestoreReply`）を 1 行で出す */
export async function sessionCarryRestoreCommand(request: string, places: { readonly work: string; readonly relayRoot: string }, input: Readable, out: (line: string) => void): Promise<number> {
  const parsed = restoreRequest.parse(JSON.parse(request));
  const reply = await restoreSessionCarry({ request: parsed, work: places.work, relay: join(places.relayRoot, parsed.facts.session_id) }, input).catch((error: unknown) => {
    if (error instanceof CarryRefused) return { refused: error.code };
    throw error;
  });
  out(JSON.stringify(reply));
  return 0;
}
