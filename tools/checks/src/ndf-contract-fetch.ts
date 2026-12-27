/**
 * NDF の契約の取得（照合 `ndf-contract-check.ts` が使う）。NDF のリポジトリから 1 つのコミットの契約のファイルを取り、
 * 作業の木の固定の点を読む。
 */

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { promisify } from "node:util";

/** NDF のリポジトリ（実行の文書の「NDF との契約」） */
export const NDF_REPO_URL = "https://github.com/devbasex/ai-plugins";

/** NDF のリポジトリの中の契約の置き場（`C/`） */
export const CONTRACT_DIR = "plugins/ndf/contracts";

/** 固定の点を置く唯一のファイル */
const PIN_FILE = "ndf-pin.json";

// 固定の点のキー。参照の検査の版の比べに当たらないよう、この行に比べの記号と矢印の関数を置かない
export const PIN_KEY = "ndf_ref";

/** `ndf run` の引数と、結果 JSON のスキーマ（`C/` からの相対パス） */
export const ARGS_PATH = "schemas/io/run.args.schema.json";
export const RESULT_PATH = "schemas/io/run.result.schema.json";
/** 結果 JSON のスキーマが参照する、承認の材料の形。参照するファイルは $ref を辿って読むので、ここに並べなくても読む */
export const MATERIAL_PATH = "schemas/approval-material.schema.json";

/**
 * 形の版（`metrics.status_version`）の値を決める NDF のコードの場所と定数の名前（#1608）。契約のスキーマは値を持たないので、固定の点のコードから読む。
 * `run` は `ndf run --status`、`supervisor` は `ndf supervisor --status` の版で、別々に上がる
 */
export const VERSION_SOURCES = {
  run: { path: "plugins/ndf/src/ndf/domains/run/report.py", name: "STATUS_VERSION" },
  supervisor: { path: "plugins/ndf/src/ndf/domains/queue/status.py", name: "STATE_FORMAT" },
} as const;
export type VersionSource = keyof typeof VERSION_SOURCES;

/** NDF が配る環境定義の見本（#2903。docs/nd-factory/local-environment.md の「NDF との分担」） */
export const LOCAL_ENV_SAMPLES = ["web/.ndf/local-env.json", "mobile/expo.local-env.json", "mobile/flutter.local-env.json"].map((path) => `plugins/ndf/skills/local-env/assets/${path}`);

/** 取るコミット。固定の点はコミットを、先端はリポジトリの既定の枝（`HEAD` が指す枝）を引く */
export type ContractRev = { kind: "fixed"; commit: string } | { kind: "tip" };

/**
 * 1 つのコミットの契約のファイル。`json` の鍵は `C/` からの相対パス。`versions` は、そのコミットの NDF が返す形の版
 * （コードか定数が見つからなければ null。照合が食い違いにする）。`samples` は、環境定義の見本の中身（パスごと。無ければ null）
 */
export type ContractFiles = { commit: string; json: Record<string, unknown>; versions: Record<VersionSource, number | null>; samples: Record<string, string | null> };

/** コードの中の `<名前> = <整数>` の行から値を読む。無ければ null */
export const versionIn = (text: string, name: string): number | null => {
  const found = new RegExp(`^${name}\\s*=\\s*(\\d+)\\b`, "m").exec(text)?.[1];
  return found === undefined ? null : Number(found);
};

/** 契約を取れない・読めない */
export class ContractFetchError extends Error {
  name = "ContractFetchError";
}

const COMMIT = /^[0-9a-f]{40}$/;
const execFileAsync = promisify(execFile);

async function git(dir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new ContractFetchError(`git ${args[0] ?? ""} が失敗した${stderr === "" ? "" : `: ${stderr.split("\n")[0]}`}`);
  }
}

/** リポジトリの既定の枝（`HEAD` が指す枝）の参照の名前を引く。枝の名前は書き込まない */
async function defaultBranch(workDir: string, repoUrl: string): Promise<string> {
  const head = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(await git(workDir, ["ls-remote", "--symref", repoUrl, "HEAD"]));
  if (head?.[1] === undefined) throw new ContractFetchError("既定の枝（HEAD が指す枝）を引けない");
  return head[1];
}

/** スキーマの中の、ほかのファイルへの $ref（`#` の前）。同じファイルの中の参照は除く */
function fileRefs(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(fileRefs);
  if (typeof node !== "object" || node === null) return [];
  return Object.entries(node).flatMap(([key, value]) => (key === "$ref" && typeof value === "string" ? [value.split("#")[0] ?? ""].filter((ref) => ref !== "") : fileRefs(value)));
}

/** NDF のリポジトリから 1 つのコミットを深さ 1 で取り、契約のファイル（引数と結果のスキーマと、その参照先）を読む */
export async function fetchContract(rev: ContractRev, repoUrl: string, workDir: string): Promise<ContractFiles> {
  if (rev.kind === "fixed" && !COMMIT.test(rev.commit)) {
    throw new ContractFetchError(`固定の点がコミットの形（40 桁の 16 進）でない: ${rev.commit}`);
  }
  await mkdir(workDir, { recursive: true });
  await git(workDir, ["init", "-q"]);
  const target = rev.kind === "fixed" ? rev.commit : await defaultBranch(workDir, repoUrl);
  await git(workDir, ["fetch", "-q", "--depth", "1", "--no-tags", "--", repoUrl, target]);
  const commit = (await git(workDir, ["rev-parse", "FETCH_HEAD"])).trim();
  if (rev.kind === "fixed" && commit !== rev.commit) {
    throw new ContractFetchError(`取ったコミット ${commit} が固定の点 ${rev.commit} と違う`);
  }
  const json: Record<string, unknown> = {};
  // 引数と結果のスキーマから、ほかのファイルへの $ref を辿って読む。NDF が参照先を足しても、照合を直さずに読める
  const queue = [ARGS_PATH, RESULT_PATH];
  for (let path = queue.shift(); path !== undefined; path = queue.shift()) {
    if (path in json) continue;
    const full = `${CONTRACT_DIR}/${path}`;
    let text: string;
    try {
      text = await git(workDir, ["show", `${commit}:${full}`]);
    } catch {
      throw new ContractFetchError(`契約のファイルが無い: ${full}`);
    }
    try {
      json[path] = JSON.parse(text);
    } catch {
      throw new ContractFetchError(`契約のファイルが JSON でない: ${full}`);
    }
    queue.push(...fileRefs(json[path]).map((ref) => posix.normalize(posix.join(posix.dirname(path), ref))));
  }
  const versions = { run: null, supervisor: null } as ContractFiles["versions"];
  for (const [kind, { path, name }] of Object.entries(VERSION_SOURCES) as [VersionSource, (typeof VERSION_SOURCES)[VersionSource]][]) {
    // コードが動けば、照合が「版を読めない」と食い違いにする。取得の失敗（終了コード 2）と分ける
    const text = await git(workDir, ["show", `${commit}:${path}`]).catch(() => null);
    versions[kind] = text === null ? null : versionIn(text, name);
  }
  const samples = Object.fromEntries(await Promise.all(LOCAL_ENV_SAMPLES.map(async (path) => [path, await git(workDir, ["show", `${commit}:${path}`]).catch(() => null)] as const)));
  return { commit, json, versions, samples };
}

/**
 * 一時ディレクトリを作り、固定の点の契約を取得して `body` に渡し、終われば一時ディレクトリを片付ける。
 * 固定の点の契約を取得できなければ stderr に書いて 2 を返す。`body` は同じ一時ディレクトリを使える
 */
export async function withFixedContract(
  env: NodeJS.ProcessEnv,
  prefix: string,
  pinned: string,
  repoUrl: string,
  body: (fixed: ContractFiles, work: string) => Promise<number>,
): Promise<number> {
  const work = await mkdtemp(join(env.RUNNER_TEMP ?? tmpdir(), prefix));
  try {
    let fixed: ContractFiles;
    try {
      fixed = await fetchContract({ kind: "fixed", commit: pinned }, repoUrl, join(work, "fixed"));
    } catch (error) {
      if (!(error instanceof ContractFetchError)) throw error;
      process.stderr.write(`error: 固定の点 ${pinned} の契約を読めない: ${error.message}\n`);
      return 2;
    }
    return await body(fixed, work);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** 作業の木の `ndf-pin.json` から固定の点のコミットを読む */
export async function readPinnedCommit(root: string): Promise<string> {
  const parsed: unknown = JSON.parse(await readFile(join(root, PIN_FILE), "utf8"));
  const commit = (parsed as Record<string, unknown> | null)?.[PIN_KEY];
  if (typeof commit !== "string") throw new Error(`${PIN_FILE} に固定の点のキーの文字列が無い`);
  return commit;
}
