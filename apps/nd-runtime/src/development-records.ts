import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { developmentRecord, type DevelopmentRecord, DEVELOPMENTS_FOLDER } from "@nd-factory/contracts/development/record";
import { z } from "zod";
import { type CommandResult, createCommandRunner } from "./command.ts";
import { DevelopmentError } from "./development-github.ts";

// 移行の記録を ndf-home の既定のブランチから読み、そこへ直に push する（issues/3476/design.md の「移行の記録」）。
// 正は GitHub の側だけに置く。会話の AI が使っている作業場所のブランチ・index・ファイルには触らない

const TIMEOUT_MS = 60_000;
/** ほかの push とぶつかったときに、読み直して出し直す回数 */
const PUSH_TRIES = 5;

const pathOf = (folder: string): string => `${DEVELOPMENTS_FOLDER}/${folder}/record.json`;

/** 移行の記録のフォルダの中の 1 つ。path はそのフォルダからの相対。bytes が null なら、ふつうのファイルでない（シンボリックリンクなど） */
export type FolderFile = { readonly path: string; readonly bytes: Uint8Array | null };

/** 取得した時点の記録 */
export type Records = {
  /** 取得した既定のブランチのコミット */
  readonly commit: string;
  readonly folders: () => Promise<string[]>;
  /** 無ければ null。形が違えば投げる */
  readonly read: (folder: string) => Promise<DevelopmentRecord | null>;
  /** record.json のほかのファイルの中身 */
  readonly files: (folder: string) => Promise<FolderFile[]>;
};
/** texts は、記録と同じコミットで替える、フォルダの中のほかの文（パスはフォルダからの相対） */
export type FiledRecord = { readonly folder: string; readonly record: DevelopmentRecord; readonly texts?: Readonly<Record<string, string>> };
/** write は push する記録。null なら何も書かない */
type Decision<T> = { readonly write: FiledRecord | null; readonly result: T };

/** 1 つのコミットで替える文。files のキーは、リポジトリの根からのパス */
type Texts = { readonly files: Readonly<Record<string, string>>; readonly message: string };

export type RecordStore = {
  readonly latest: () => Promise<Records>;
  /** 前に取得した既定のブランチのコミットの版 */
  readonly at: (commit: string) => Records;
  /** decide が決めた記録を push し、result を返す。ほかの push とぶつかれば、新しい記録で decide からやり直す。push できなければ投げる */
  readonly update: <T>(decide: (records: Records) => Promise<Decision<T>>) => Promise<T>;
  /** 既定のブランチの、記録でないファイル 1 つの文を替えて push する。変わらなければ push しない。ファイルが無ければ、何もせずに偽 */
  readonly edit: (path: string, change: (text: string) => string) => Promise<boolean>;
};

const textsOf = ({ folder, record, texts = {} }: FiledRecord): Texts => {
  const files = { "record.json": `${JSON.stringify(developmentRecord.parse(record), null, 2)}\n`, ...texts };
  return { files: Object.fromEntries(Object.entries(files).map(([name, text]) => [`${DEVELOPMENTS_FOLDER}/${folder}/${name}`, text])), message: `移行の記録を書く: ${folder}` };
};

/** git の blob の ID */
export const blobSha = (bytes: Uint8Array): string => createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");

const reasonIn = ({ stdout, stderr }: CommandResult): string => `${stdout}\n${stderr}`.trim().slice(-500);

/** dir は ndf-home の clone */
export function createRecordStore(dir: string, env: NodeJS.ProcessEnv): RecordStore {
  const gitWith = (more: NodeJS.ProcessEnv) => {
    // 出力を読んで見分けるので、言語をそろえる。認証を聞く入力では待たない
    const git = createCommandRunner("git", { ...env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", ...more });
    const run = async (args: readonly string[], input?: string): Promise<CommandResult> => {
      try {
        return await git(args, { cwd: dir, timeoutMs: TIMEOUT_MS, ...(input === undefined ? {} : { input }) });
      } catch (error) {
        throw new DevelopmentError(`ndf-home の git を実行できない（${error instanceof Error ? error.message : String(error)}）`, { cause: error });
      }
    };
    const must = async (args: readonly string[], input?: string): Promise<string> => {
      const result = await run(args, input);
      if (result.code !== 0) throw new DevelopmentError(`ndf-home の git ${args[0] ?? ""} が失敗した: ${reasonIn(result)}`);
      return result.stdout;
    };
    return { run, must };
  };
  const { run, must } = gitWith({});
  // 画像も扱うので、文字にせず base64 で受ける。git が途中で失敗しても、blob の ID が合わずに分かる
  const shell = createCommandRunner("sh", { ...env, LC_ALL: "C" });
  const bytesOf = async (sha: string): Promise<Uint8Array> => {
    const { stdout } = await shell(["-c", 'git cat-file blob "$1" | base64', "sh", sha], { cwd: dir, timeoutMs: TIMEOUT_MS });
    const bytes = new Uint8Array(Buffer.from(stdout, "base64"));
    if (blobSha(bytes) !== sha) throw new DevelopmentError("ndf-home の渡す文書を読めない。同じコマンドをもう一度実行する");
    return bytes;
  };

  const fetchTip = async (): Promise<{ branch: string; tip: string }> => {
    const heads = await must(["ls-remote", "--symref", "origin", "HEAD"]);
    const branch = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(heads)?.[1];
    const tip = /^([0-9a-f]{40})\tHEAD$/m.exec(heads)?.[1];
    if (branch === undefined || tip === undefined) throw new DevelopmentError("ndf-home の既定のブランチに、コミットがまだ無い");
    await must(["fetch", "-q", "--no-tags", "--no-write-fetch-head", "origin", branch]);
    return { branch, tip };
  };

  const recordsAt = (tip: string): Records => {
    const files = async (path: string): Promise<string[]> => (await must(["ls-tree", "-r", "-z", "--name-only", "--full-tree", tip, "--", path])).split("\0");
    return {
      commit: tip,
      folders: async () => (await files(`${DEVELOPMENTS_FOLDER}/`)).flatMap((path) => /^developments\/([^/]+)\/record\.json$/.exec(path)?.[1] ?? []),
      read: async (folder) => {
        const path = pathOf(folder);
        if (!(await files(path)).includes(path)) return null;
        const text = await must(["show", `${tip}:${path}`]);
        let raw: unknown;
        try {
          raw = JSON.parse(text);
        } catch (error) {
          throw new DevelopmentError(`ndf-home の ${path} が JSON でない`, { cause: error });
        }
        const parsed = developmentRecord.safeParse(raw);
        if (!parsed.success) throw new DevelopmentError(`ndf-home の ${path} の形が違う: ${z.prettifyError(parsed.error)}`);
        return parsed.data;
      },
      files: async (folder) => {
        const root = `${DEVELOPMENTS_FOLDER}/${folder}/`;
        const rows = (await must(["ls-tree", "-r", "-z", "--full-tree", tip, "--", root])).split("\0").filter((row) => row !== "" && !row.endsWith(`\t${pathOf(folder)}`));
        return await Promise.all(
          rows.map(async (row): Promise<FolderFile> => {
            const [entry = "", path = ""] = row.split("\t");
            const [mode = "", , sha = ""] = entry.split(" ");
            return { path: path.slice(root.length), bytes: mode.startsWith("100") ? await bytesOf(sha) : null };
          }),
        );
      },
    };
  };

  /** 渡された文だけを替えたコミット。index は一時のものを使う */
  const commitOn = async (tip: string, { files, message }: Texts): Promise<string> => {
    const temporary = await mkdtemp(join(tmpdir(), "nd-development-"));
    try {
      const staged = gitWith({ GIT_INDEX_FILE: join(temporary, "index") });
      await staged.must(["read-tree", tip]);
      for (const [path, text] of Object.entries(files)) {
        const blob = (await must(["hash-object", "-w", "--stdin"], text)).trim();
        await staged.must(["update-index", "--add", "--cacheinfo", `100644,${blob},${path}`]);
      }
      const tree = (await staged.must(["write-tree"])).trim();
      return (await must(["commit-tree", tree, "-p", tip, "-m", message])).trim();
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  };

  /** decide が決めた文を push する。write が null なら何も書かない。ほかの push とぶつかれば、新しい先頭で decide からやり直す */
  const pushOn = async <T>(decide: (tip: string) => Promise<{ readonly write: Texts | null; readonly result: T }>): Promise<T> => {
    for (let tries = 0; tries < PUSH_TRIES; tries += 1) {
      const { branch, tip } = await fetchTip();
      const { write, result } = await decide(tip);
      if (write === null) return result;
      const pushed = await run(["push", "-q", "origin", `${await commitOn(tip, write)}:${branch}`]);
      if (pushed.code === 0) return result;
      // ブランチの保護などで断られたものは、出し直しても通らない
      if (!/fetch first|non-fast-forward|cannot lock ref/.test(pushed.stderr)) throw new DevelopmentError(`移行の記録を ndf-home へ push できない: ${reasonIn(pushed)}`);
    }
    throw new DevelopmentError("移行の記録の push が、ほかの push と続けて重なった。少し待ってから、同じコマンドをもう一度実行する");
  };

  return {
    latest: async () => recordsAt((await fetchTip()).tip),
    at: recordsAt,
    update: async (decide) =>
      await pushOn(async (tip) => {
        const { write, result } = await decide(recordsAt(tip));
        return { write: write === null ? null : textsOf(write), result };
      }),
    edit: async (path, change) =>
      await pushOn(async (tip) => {
        if ((await must(["ls-tree", "-z", "--name-only", "--full-tree", tip, "--", path])) === "") return { write: null, result: false };
        const before = await must(["show", `${tip}:${path}`]);
        const after = change(before);
        return { write: after === before ? null : { files: { [path]: after }, message: `${path} を書く` }, result: true };
      }),
  };
}

/** 読んだときの記録のままなら、next に替えて push する。ほかのセッションが先に変えていたら投げる */
export async function replaceRecord(store: RecordStore, before: FiledRecord, next: DevelopmentRecord, texts: FiledRecord["texts"] = {}): Promise<void> {
  const { folder } = before;
  await store.update(async (records) => {
    if (!isDeepStrictEqual(await records.read(folder), before.record)) throw new DevelopmentError(`${folder} の移行の記録を、ほかのセッションが先に進めた。同じコマンドをもう一度実行して、新しい記録から続ける`);
    return { write: { folder, record: next, texts }, result: undefined };
  });
}

export const issueNumber = (url: string): number => Number(url.split("/").at(-1));
/** 作ったことを確かめた Issue の URL */
export const madeUrls = (issues: DevelopmentRecord["issues"]): string[] => issues.flatMap(({ url }) => (url === undefined ? [] : [url]));

export const isOnboarding = ({ from }: DevelopmentRecord): boolean => from === "onboarding";
/** 印の仕組みができる前に「作り始める」を押し、Issue までできていたオンボーディング。中身はもう渡っているので、もう一度は聞かない */
export const isHandedBefore = (record: DevelopmentRecord): boolean => isOnboarding(record) && record.confirmed === undefined && record.issues.some(({ url }) => url !== undefined);
