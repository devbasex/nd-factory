import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress } from "node:zlib";
import { CARRY_KINDS, CARRY_LIMITS, CARRY_MANIFEST_ENTRY, type CarryFile, carryFileEntry, type CarryKind, type CarryManifest, carryManifest, carryOmitted, type CarryOmitted, type CarryPart, staysInWork } from "@nd-factory/contracts/session-carry";
import { idOf } from "@nd-factory/contracts/ids";
import { repoPath, utcDateTime } from "@nd-factory/contracts/values";
import { isSecretFile } from "@nd-factory/core/editor-files";
import { z } from "zod";
import { createCommandRunner } from "./command.ts";
import { CARRY_REFUSALS, carryGitEnv, CarryRefused, findRepositories, type PackedRepository, packRepository, type RepositoryPlace, sizeOf, type UntrackedFile } from "./session-carry-git.ts";
import { sha256Hex } from "./tail.ts";

// 停止したセッションの作業場所を、再開用のコピーの中身にまとめる処理（docs/nd-factory/session-move.md の「運ぶもの」「上限」「コピーの中身の形」）。
// セッションのボリュームと、会話ログの置き場（nd-relay の自分の分）を読むだけでマウントし、外とつながらない一時のコンテナの中で動く。書くのは `out` だけである。
// コンテナを起動して暗号化するのは session-carry-seal.ts、送るのは session-carry-sender.ts。ファイルの名前と中身を、ログにも投げる誤りの文にも出さない

export const CARRY_HOME = ".nd/home";
/** 束・記録・画像を置く `/work` からのパス。移す先は、ここから取り込んだ後に消す */
const CARRY_DIR = ".nd/carry";
/** 会話ログと画像の、一覧の中の `/work` からのパス。実体は会話ログの置き場（`relay`）の下にある */
export const CARRY_RELAY = { projects: `${CARRY_HOME}/.claude/projects`, images: `${CARRY_DIR}/images` } as const;

/** 運ぶ nd ランタイムの状態（`.nd` の下）。止めた実行の番号・会話の ID・待機モードの印・捌きの控え。一覧に無いものは運ばない */
const ND_STATE = ["conversation", "runs-queued", "runs-stopping", "runs-to-continue", "runs-interrupted", "queue-paused", "standby", "standby-paused", "standby-plan", "standby-held", "resume-handoff", "resume-working", "triage/ledger.jsonl"];
/** `.nd` の下の、リポジトリごとの印（計画に加えたか・巡回の値を待って加えていないか）の名前の頭 */
const ND_MARKS = ["planned-", "awaiting-patrol-"];
/** 運ぶ NDF の状態（`~/.local/state/ndf` の下）。質問と回答・設定の変更の記録。計画の優先と範囲は `.ndf/` の設定、計画は耐久ワークフローの記録に入る */
const NDF_STATE = ["ask", "settings-changes.jsonl"];
/** 会話の役と、NDF の中継の名前（session.sh の wrapper と butler） */
const TALKS = [
  { role: "organizer", wrapper: "session" },
  { role: "butler", wrapper: "butler" },
] as const;

/** 上限を超えたら外してよい、追跡していないファイルの大きさ。小さいものは外しても減らないので残す */
const BIG_UNTRACKED_BYTES = 1024 * 1024;

export const carryFacts = z.strictObject({ session_id: idOf("ses"), machine_id: idOf("mch"), generation: z.int().min(1), created_at: utcDateTime });
export type CarryFacts = z.infer<typeof carryFacts>;

export type CarryLimits = { readonly fileBytes: number; readonly partBytes: Readonly<Record<CarryPart, number>>; readonly files: number };
export type CarryPackOptions = {
  /** コピーの行と同じ値。一覧に書く */
  readonly facts: CarryFacts;
  /** 作業場所（`/work`） */
  readonly work: string;
  /** 会話ログと画像の置き場（`/nd-relay/<セッションの ID>`） */
  readonly relay: string;
  /** 2 つの分を書く、空の置き場。途中のファイルもここに作り、終わりに消す */
  readonly out: string;
  /** NDF のコマンド。省くと、作業場所にインストールしてあるもの（無ければ PATH の `ndf`） */
  readonly ndf?: string;
  readonly limits?: CarryLimits;
};
const packedPart = z.strictObject({ file: z.string(), bytes: z.int().min(1), omitted: z.array(carryOmitted) });
/** 分ごとの、暗号化の前の中身のファイル・その大きさ・外したもの。外したものの名前は、nd ランタイムが PC に残すだけで、ログにも API への要求にも出さない */
const carryPacked = z.strictObject({ first: packedPart, rest: packedPart });
export type CarryPacked = z.infer<typeof carryPacked>;
/** 一時のコンテナの中の `session-carry` の答え。まとめられなければ、理由の種類だけ */
export const carryReply = z.union([carryPacked, z.strictObject({ refused: z.enum(CARRY_REFUSALS) })]);

type Entry = CarryFile & { readonly source: string; readonly modified: number };
type Link = CarryManifest["links"][number];

const sum = (values: readonly { readonly bytes: number }[]): number => values.reduce((total, { bytes }) => total + bytes, 0);
const oldest = (entries: readonly Entry[]): Entry[] => entries.toSorted((a, b) => a.modified - b.modified);
const largest = <T extends { readonly bytes: number }>(entries: readonly T[]): T[] => entries.toSorted((a, b) => b.bytes - a.bytes);

/** 上限を超えたら外してよい、追跡していない大きいファイル */
const bigOf = (packed: readonly PackedRepository[]): UntrackedFile[] => largest(packed.flatMap(({ untracked }) => untracked).filter(({ bytes }) => bytes >= BIG_UNTRACKED_BYTES));

/** 小さいファイルが約 1 万あるので、並べて処理する */
export async function inParallel<T>(items: readonly T[], run: (one: T) => Promise<void>): Promise<void> {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 32 }, async () => {
      for (const one of queue) await run(one);
    }),
  );
}

/** 前から順に、重さの和が `excess` に届くまで選ぶ */
function takeUntil<T>(candidates: readonly T[], excess: number, weigh: (one: T) => number): T[] {
  const taken: T[] = [];
  let left = excess;
  for (const one of candidates) {
    if (left <= 0) break;
    taken.push(one);
    left -= weigh(one);
  }
  return taken;
}

/** zstd で圧縮した後の大きさ。どこにも書かない */
async function compressedSize(path: string): Promise<number> {
  let bytes = 0;
  const count = new Writable({
    write(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      done();
    },
  });
  await pipeline(createReadStream(path), createZstdCompress(), count);
  return bytes;
}

/** これより小さいファイルは一度に読む。`.ndf/` には小さいファイルが約 1 万あり、1 つずつ流して読むと遅い */
const READ_WHOLE_BYTES = 1024 * 1024;

export async function sha256Of(path: string, bytes: number): Promise<string> {
  if (bytes < READ_WHOLE_BYTES) return sha256Hex(await readFile(path));
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** 1 ファイルの上限を超えるか。元の大きさが上限を超えるものだけを、1 つで圧縮して測る */
const exceeds = async (path: string, limit: number): Promise<boolean> => (await stat(path)).size > limit && (await compressedSize(path)) > limit;

async function entryOf(kind: CarryKind, path: string, source: string): Promise<Entry> {
  const info = await stat(source);
  return { kind, path, source, bytes: info.size, sha256: await sha256Of(source, info.size), executable: (info.mode & 0o100) !== 0, modified: info.mtimeMs };
}

const exists = async (path: string): Promise<boolean> => await access(path).then(() => true, () => false);
const isUnreadable = (error: unknown): boolean => ["EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");

/** 運ぶファイルを集める入れ物。運べない名前・リンク・特別なファイルと、1 ファイルの上限を超えたものを外す */
class Collection {
  readonly entries: Entry[] = [];
  readonly links: { readonly part: CarryPart; readonly link: Link }[] = [];
  readonly omitted: Record<CarryPart, CarryOmitted[]> = { first: [], rest: [] };
  readonly #fileBytes: number;

  constructor(fileBytes: number) {
    this.#fileBytes = fileBytes;
  }

  omit(part: CarryPart, path: string, bytes: number, reason: CarryOmitted["reason"]): void {
    this.omitted[part].push({ path: path.slice(0, 4_096), bytes, reason });
  }

  /** 外してはならないもの。無いか、運べなければ断る */
  async must(kind: CarryKind, path: string, source: string): Promise<void> {
    if (await this.#exceeds(source)) throw new CarryRefused("too_large", `外せない中身（${kind}）が 1 ファイルの上限を超えた`);
    this.entries.push(await entryOf(kind, path, source));
  }

  /** `source` のファイルかフォルダーを、`path` として集める。無ければ何もしない。`skip` に当たる所は、たどらない */
  async add(kind: CarryKind, path: string, source: string, skip: (source: string) => boolean = () => false): Promise<void> {
    if (skip(source)) return;
    const part = CARRY_KINDS[kind];
    const info = await lstat(source).catch(() => null);
    if (info === null) return;
    try {
      if (info.isDirectory()) {
        for (const name of (await readdir(source)).sort()) await this.add(kind, `${path}/${name}`, join(source, name), skip);
        return;
      }
      if (info.isSymbolicLink()) {
        const target = await readlink(source);
        if (repoPath.safeParse(path).success && target.length <= 4_096 && staysInWork(path, target)) this.links.push({ part, link: { path, target } });
        else this.omit(part, path, 0, "unsupported");
        return;
      }
      // ソケットなどの特別なファイルと、秘密の置き場の名前のファイルは運ばない
      if (!info.isFile() || !repoPath.safeParse(path).success || isSecretFile(path)) this.omit(part, path, info.size, "unsupported");
      else if (await this.#exceeds(source)) this.omit(part, path, info.size, "file_limit");
      else this.entries.push(await entryOf(kind, path, source));
    } catch (error) {
      if (!isUnreadable(error)) throw error;
      this.omit(part, path, info.size, "unsupported");
    }
  }

  async #exceeds(source: string): Promise<boolean> {
    return await exceeds(source, this.#fileBytes);
  }
}

/** 今の会話の ID。最後の会話は NDF の中継の記録、無ければ停止の手順が残したものから読む */
async function talksOf(work: string): Promise<{ readonly role: "organizer" | "butler"; readonly conversation_id: string }[]> {
  const talks = [];
  for (const { role, wrapper } of TALKS) {
    // `ndf relay ls` は錠のファイルに書くので、読むだけのマウントでは打てない
    const record = await readFile(join(work, CARRY_HOME, ".local/state/ndf/relay/wrappers", wrapper, "wrapper.json"), "utf8").catch(() => "{}");
    const recorded = (() => {
      try {
        return (JSON.parse(record) as { session_id?: unknown }).session_id;
      } catch {
        return undefined;
      }
    })();
    const id = typeof recorded === "string" && recorded !== "" ? recorded : role === "organizer" ? (await readFile(join(work, ".nd/conversation"), "utf8").catch(() => "")).trim() : "";
    if (id !== "") talks.push({ role, conversation_id: id });
  }
  return talks;
}

/** 会話ログと画像。続ける会話の会話ログだけを最初の分に入れ、会話ログのある会話だけを返す */
async function collectTalks(found: Collection, work: string, relay: string): Promise<Extract<CarryManifest, { part: "first" }>["conversations"]> {
  const talks = await talksOf(work);
  const projects = join(relay, "projects");
  const at = CARRY_RELAY.projects;
  const continued = new Map<string, (typeof talks)[number]>();
  for (const folder of await readdir(projects, { withFileTypes: true }).catch(() => [])) {
    if (!folder.isDirectory()) continue;
    for (const talk of talks) {
      const log = join(projects, folder.name, `${talk.conversation_id}.jsonl`);
      if (!(await exists(log))) continue;
      await found.must("conversation", `${at}/${folder.name}/${talk.conversation_id}.jsonl`, log);
      continued.set(log, talk);
    }
  }
  await found.add("transcript", at, projects, (source) => continued.has(source));
  await found.add("transcript", CARRY_RELAY.images, join(relay, "images"));
  return [...new Set(continued.values())];
}

/** 作業場所にインストールしてある NDF のコマンド。無ければ、イメージに入っているもの */
export async function installedNdf(work: string): Promise<string> {
  try {
    const { plugins } = JSON.parse(await readFile(join(work, CARRY_HOME, ".claude/plugins/installed_plugins.json"), "utf8")) as { plugins: Record<string, { scope: string; installPath: string }[]> };
    const root = plugins["ndf@ai-plugins"]?.find(({ scope }) => scope === "user")?.installPath;
    if (root !== undefined && (await exists(join(root, "bin/ndf")))) return join(root, "bin/ndf");
  } catch {
    // 読めなければ、イメージに入っているものを使う
  }
  return "ndf";
}

const isRunDatabase = (path: string): boolean => /\/dbos\.(?:sqlite(?:-wal|-shm)?|checked)$/.test(path);

/** 耐久ワークフローの記録を、NDF の書き出しの口で絞って集める。記録が 1 つも無ければ打たない */
async function collectRecords(found: Collection, work: string, places: readonly RepositoryPlace[], scratch: string, command: string | undefined): Promise<void> {
  const databases = [join(work, CARRY_HOME, ".local/state/ndf/queue/dbos.sqlite"), ...places.map(({ directory }) => join(directory, ".ndf/run/dbos.sqlite"))];
  const [first] = places;
  if (first === undefined || !(await Promise.all(databases.map(exists))).includes(true)) return;
  const file = join(scratch, "records.sqlite");
  // 依存の環境は作業場所に用意してある。外とつながらず、作業場所に書けないので、同期を打たせない
  const env = { ...carryGitEnv(), HOME: join(work, CARRY_HOME), UV_NO_SYNC: "1", UV_CACHE_DIR: join(scratch, "uv") };
  const result = await createCommandRunner(command ?? (await installedNdf(work)), env)(["supervisor", "--export", file, ...places.flatMap(({ directory }) => ["--repo", directory])], { cwd: first.directory }).catch(() => null);
  // 記録を欠いたまま続けると、済んだ工程をもう一度流して PR を二重に作りうる
  if (result?.code !== 0 || !(await exists(file))) throw new CarryRefused("records", "耐久ワークフローの記録を書き出せない");
  await found.must("run_record", `${CARRY_DIR}/records.sqlite`, file);
}

/** `.ndf/` のうち `.gitignore` に当たるもの。追跡しているものは Git が、追跡していないものは束が運ぶ */
async function collectNdf(found: Collection, work: string, places: readonly RepositoryPlace[]): Promise<void> {
  for (const { path } of places.flatMap(({ worktrees }) => worktrees)) {
    const listed = await createCommandRunner("git", carryGitEnv())(["ls-files", "--others", "--ignored", "--exclude-standard", "-z", "--", ".ndf"], { cwd: path });
    if (listed.code !== 0) throw new CarryRefused("git", "`.ndf/` のファイルの一覧を読めない");
    const names = listed.stdout.split("\0").filter((name) => name !== "" && !name.endsWith("/") && !/^\.ndf\/(?:tmp|var)\//.test(name) && !isRunDatabase(name));
    await inParallel(names, async (name) => await found.add("ndf", `${path.slice(work.length + 1)}/${name}`, join(path, name)));
  }
}

async function collectState(found: Collection, work: string): Promise<void> {
  const marks = (await readdir(join(work, ".nd")).catch(() => [])).filter((name) => ND_MARKS.some((head) => name.startsWith(head)));
  for (const name of [...ND_STATE, ...marks]) await found.add("state", `.nd/${name}`, join(work, ".nd", name));
  for (const name of NDF_STATE) await found.add("state", `${CARRY_HOME}/.local/state/ndf/${name}`, join(work, CARRY_HOME, ".local/state/ndf", name));
}

/** `/work` の直下とホームの、ドットで始まらないもの。リポジトリと worktree の中はたどらない */
async function collectOutside(found: Collection, work: string, places: readonly RepositoryPlace[], unsupported: readonly string[]): Promise<void> {
  // GitHub から取り直せないリポジトリは、一部だけを運ぶと壊れるので、全体を外して名前を出す
  for (const directory of unsupported) found.omit("rest", directory.slice(work.length + 1), await sizeOf(directory), "unsupported");
  const apart = new Set([...unsupported, ...places.flatMap(({ directory, worktrees }) => [directory, ...worktrees.map(({ path }) => path)])]);
  for (const folder of ["", CARRY_HOME]) {
    for (const name of (await readdir(join(work, folder)).catch(() => [])).sort()) {
      if (name.startsWith(".")) continue;
      await found.add("outside", folder === "" ? name : `${folder}/${name}`, join(work, folder, name), (source) => apart.has(source) || source.endsWith("/node_modules"));
    }
  }
}

/** 一覧とファイルの中身を 1 つの tar にし、zstd で圧縮して `file` に書く。大きさを返す */
async function writePart(file: string, manifest: CarryManifest, sources: readonly string[], scratch: string): Promise<number> {
  const stage = await mkdtemp(join(scratch, "stage-"));
  await mkdir(join(stage, "files"));
  await writeFile(join(stage, CARRY_MANIFEST_ENTRY), JSON.stringify(carryManifest.parse(manifest)));
  await inParallel([...sources.entries()], async ([index, source]) => await symlink(source, join(stage, carryFileEntry(index))));
  const names = join(stage, "names");
  await writeFile(names, [CARRY_MANIFEST_ENTRY, ...sources.map((_, index) => carryFileEntry(index))].map((name) => `${name}\n`).join(""));
  // 中身はリンクの先から読む。元の持ち主の名前は書かない
  const tar = spawn("tar", ["--create", "--dereference", "--hard-dereference", "--owner=0", "--group=0", "--numeric-owner", "--file=-", `--directory=${stage}`, `--files-from=${names}`], { stdio: ["ignore", "pipe", "ignore"] });
  const ended = new Promise<number | null>((resolve, reject) => {
    tar.on("error", reject);
    tar.on("close", resolve);
  });
  const [code] = await Promise.all([ended, pipeline(tar.stdout, createZstdCompress(), createWriteStream(file, { mode: 0o600 }))]);
  if (code !== 0) throw new CarryRefused("failed", `tar が終了コード ${code ?? "なし"} で終わった`);
  await rm(stage, { recursive: true });
  return (await stat(file)).size;
}

async function pack(opts: CarryPackOptions, scratch: string): Promise<CarryPacked> {
  const limits = opts.limits ?? CARRY_LIMITS;
  const work = await realpath(opts.work);
  const found = new Collection(limits.fileBytes);
  const { repositories: places, unsupported } = await findRepositories(work);
  const conversations = await collectTalks(found, work, opts.relay);
  await collectRecords(found, work, places, scratch, opts.ndf);
  await collectNdf(found, work, places);
  await collectState(found, work);
  await collectOutside(found, work, places, unsupported);

  let kept = found.entries;
  const drop = (dropped: readonly Entry[], reason: CarryOmitted["reason"]): void => {
    for (const { kind, path, bytes } of dropped) found.omit(CARRY_KINDS[kind], path, bytes, reason);
    const gone = new Set(dropped);
    kept = kept.filter((one) => !gone.has(one));
  };
  const linksOf = (part: CarryPart): Link[] => found.links.flatMap((one) => (one.part === part ? [one.link] : []));
  // 上限を超えたときに外す順（session-move.md の「上限」）。追跡していない大きいファイルは束の中なので、最初の分をまとめる所で外す
  const oldLogs = (): Entry[] => oldest(kept.filter(({ kind }) => kind === "transcript"));
  const outside = (): Entry[] => largest(kept.filter(({ kind }) => kind === "outside"));
  const runLogs = (): Entry[] => oldest(kept.filter(({ kind, path }) => kind === "ndf" && path.includes("/.ndf/run/")));

  const excess = kept.length + found.links.length + places.length - limits.files;
  const dropped = takeUntil([...oldLogs(), ...outside(), ...runLogs()], excess, () => 1);
  if (dropped.length < excess) throw new CarryRefused("too_large", "外せない中身だけで、ファイルの数の上限を超えた");
  drop(dropped, "count_limit");

  const common = { format: 1, ...opts.facts } as const;

  const packRest = async (): Promise<number> => {
    for (;;) {
      const entries = kept.filter(({ kind }) => CARRY_KINDS[kind] === "rest");
      const file = join(opts.out, PART_FILES.rest);
      const size = await writePart(file, { part: "rest", ...common, files: entries.map(fileOf), links: linksOf("rest"), omitted: found.omitted.rest }, entries.map(({ source }) => source), scratch);
      const over = size - limits.partBytes.rest;
      if (over <= 0) return size;
      // 圧縮した後の大きさは 1 つずつは分からないので、全体の縮み方で見積もり、足りなければもう一度外す
      const ratio = size / Math.max(1, sum(entries));
      const next = takeUntil([...oldLogs(), ...outside()], over, ({ bytes }) => bytes * ratio);
      if (next.length === 0) throw new CarryRefused("too_large", "外せる中身を外しても、後の分の上限を超えた");
      drop(next, "part_limit");
    }
  };

  // 束に入れない、追跡していないファイル。外すたびに束を作り直す
  const skip = new Set<string>();
  const cut = (files: readonly UntrackedFile[], reason: CarryOmitted["reason"]): void => {
    for (const { path, bytes } of files) {
      skip.add(path);
      found.omit("first", path, bytes, reason);
    }
  };
  const apart = [...unsupported, ...places.flatMap(({ directory, worktrees }) => [directory, ...worktrees.map(({ path }) => path)])];
  /** 1 ファイルの上限に収まる束を作る */
  const bundle = async (): Promise<{ made: string; packed: PackedRepository[]; bundles: Entry[] }> => {
    for (;;) {
      const made = await mkdtemp(join(scratch, "git-"));
      const packed: PackedRepository[] = [];
      const bundles: Entry[] = [];
      const before = skip.size;
      for (const [index, place] of places.entries()) {
        const file = join(made, `${index}.bundle`);
        const path = `${CARRY_DIR}/${index}.bundle`;
        const one = await packRepository(place, { root: work, scratch: join(made, String(index)), bundle: { file, path }, apart, skip });
        packed.push(one);
        for (const each of one.untracked) if (await exceeds(each.source, limits.fileBytes)) cut([each], "file_limit");
        if (one.entry.bundle === null) continue;
        bundles.push(await entryOf("git_bundle", path, file));
        if (skip.size > before || !(await exceeds(file, limits.fileBytes))) continue;
        const next = takeUntil(bigOf([one]), (await stat(file)).size - limits.fileBytes, ({ bytes }) => bytes);
        if (next.length === 0) throw new CarryRefused("too_large", "Git の変更だけで、1 ファイルの上限を超えた");
        cut(next, "part_limit");
      }
      if (skip.size === before) return { made, packed, bundles };
      await rm(made, { recursive: true });
    }
  };

  const packFirst = async (): Promise<{ size: number; omitted: CarryOmitted[] }> => {
    for (;;) {
      const { made, packed, bundles } = await bundle();
      const entries = [...bundles, ...kept.filter(({ kind }) => CARRY_KINDS[kind] === "first")];
      const omitted = [...found.omitted.first, ...packed.flatMap((one) => one.omitted)];
      const manifest = { part: "first", ...common, files: entries.map(fileOf), links: linksOf("first"), omitted, conversations, repositories: packed.map(({ entry }) => entry) } as const;
      const size = await writePart(join(opts.out, PART_FILES.first), manifest, entries.map(({ source }) => source), scratch);
      await rm(made, { recursive: true });
      const over = size - limits.partBytes.first;
      if (over <= 0) return { size, omitted };
      const big = takeUntil(bigOf(packed), over, ({ bytes }) => bytes);
      if (big.length > 0) {
        cut(big, "part_limit");
        continue;
      }
      const ratio = size / Math.max(1, sum(entries));
      const next = takeUntil(runLogs(), over, ({ bytes }) => bytes * ratio);
      if (next.length === 0) throw new CarryRefused("too_large", "外せない中身だけで、最初の分の上限を超えた");
      drop(next, "part_limit");
    }
  };

  const first = await packFirst();
  const rest = await packRest();
  return {
    first: { file: join(opts.out, PART_FILES.first), bytes: first.size, omitted: first.omitted },
    rest: { file: join(opts.out, PART_FILES.rest), bytes: rest, omitted: found.omitted.rest },
  };
}

const PART_FILES: Readonly<Record<CarryPart, string>> = { first: "first.tar.zst", rest: "rest.tar.zst" };
const fileOf = ({ kind, path, bytes, sha256, executable }: Entry): CarryFile => ({ kind, path, bytes, sha256, executable });

/** 作業場所を最初の分と後の分にまとめ、`out` に書く。まとめられなければ、理由を `CarryRefused` で投げ、どちらの分も残さない */
export async function packSessionCarry(opts: CarryPackOptions): Promise<CarryPacked> {
  const scratch = await mkdtemp(join(opts.out, "making-"));
  try {
    return await pack(opts, scratch);
  } catch (error) {
    for (const name of Object.values(PART_FILES)) await rm(join(opts.out, name), { force: true });
    // 形の検査とファイルの読み書きの誤りは、文に名前が入りうるので種類だけを残す
    throw error instanceof CarryRefused ? error : new CarryRefused("failed", `コピーをまとめられない（${(error as NodeJS.ErrnoException).code ?? (error as Error).name}）`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** 一時のコンテナの中で `session-carry <事実の JSON>` を行い、答え（`carryReply`）を 1 行で出す。できた 2 つの分は、nd ランタイムが読んだ後にコンテナごと消える */
export async function sessionCarryCommand(facts: string, places: { readonly work: string; readonly relayRoot: string }, out: (line: string) => void): Promise<number> {
  const parsed = carryFacts.parse(JSON.parse(facts));
  const reply = await packSessionCarry({ facts: parsed, work: places.work, relay: join(places.relayRoot, parsed.session_id), out: await mkdtemp(join(tmpdir(), "nd-carry-")) }).catch((error: unknown) => {
    if (error instanceof CarryRefused) return { refused: error.code };
    throw error;
  });
  out(JSON.stringify(reply));
  return 0;
}
