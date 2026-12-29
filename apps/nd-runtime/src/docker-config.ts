import { spawn } from "node:child_process";
import { lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { createCommandRunner, type CommandRunner, createPipeRunner, type PipeRunner } from "./command.ts";
import type { EditorExec } from "./editor.ts";
import { isErrno } from "./state.ts";

// nd ランタイムがイメージを組み立てて取るときに使う、専用の Docker の設定（docs/nd-factory/detail/session-images.md の「イメージ」）。
// 使うイメージはすべて公開のものなので、利用者の認証情報（credsStore・credHelpers・auths）を読まない。
// macOS のキーチェーンにある認証情報は、画面のある操作を待って返らないことがあり、組み立てが止まる。
// 接続先（docker context）とプラグイン（buildx）とプロキシは、利用者の設定から引き継ぐ。利用者の設定のファイルは読むだけで変えない

/** 状態ディレクトリの中の、専用の設定の置き場 */
const CONFIG_DIR = "docker-config";

/** 利用者の設定から引き継ぐ値。認証情報に当たるキーは引き継がない */
const INHERITED_KEYS = ["currentContext", "proxies"] as const;

/** 利用者の Docker の設定の置き場（`DOCKER_CONFIG` か `~/.docker`） */
const userDockerConfigDir = (env: NodeJS.ProcessEnv, home: string): string => {
  const set = env.DOCKER_CONFIG;
  return set !== undefined && set !== "" ? set : join(home, ".docker");
};

async function readUserConfig(userDir: string): Promise<Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(userDir, "config.json"), "utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    // 無いか読めない。Docker の既定と同じく、何も引き継がない
    return {};
  }
}

/**
 * 専用の設定（`config.json` と、利用者の `contexts` への参照）を `<dir>/docker-config` に作り直し、その置き場を返す。
 * プラグインは、利用者の `cli-plugins` と `cliPluginsExtraDirs` から探す
 */
export async function prepareDockerConfig(dir: string, env: NodeJS.ProcessEnv, home: string): Promise<string> {
  const userDir = userDockerConfigDir(env, home);
  const user = await readUserConfig(userDir);
  const extra = Array.isArray(user["cliPluginsExtraDirs"]) ? user["cliPluginsExtraDirs"].filter((d): d is string => typeof d === "string") : [];
  const config: Record<string, unknown> = { cliPluginsExtraDirs: [join(userDir, "cli-plugins"), ...extra] };
  for (const key of INHERITED_KEYS) if (user[key] !== undefined) config[key] = user[key];

  const target = join(dir, CONFIG_DIR);
  await rm(target, { recursive: true, force: true });
  await mkdir(target, { recursive: true, mode: 0o700 });
  await writeFile(join(target, "config.json"), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  // context の接続先と TLS の鍵は `contexts/` にある。写さずに参照し、利用者が変えた接続先をそのまま使う
  const contexts = join(userDir, "contexts");
  try {
    if ((await lstat(contexts)).isDirectory()) await symlink(contexts, join(target, "contexts"), "dir");
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
  return target;
}

/** 専用の設定で `docker` を打つときの環境変数。設定は初めて使うときに 1 回だけ作る。作れなければ、その回の呼び出しが投げ、次の回に作り直す */
function isolatedDockerEnv(dir: string, env: NodeJS.ProcessEnv, home: string): () => Promise<NodeJS.ProcessEnv> {
  let ready: Promise<NodeJS.ProcessEnv> | null = null;
  return async () => {
    ready ??= prepareDockerConfig(dir, env, home).then(
      (config) => ({ ...env, DOCKER_CONFIG: config }),
      (error: unknown) => {
        ready = null;
        throw error;
      },
    );
    return await ready;
  };
}

/** 専用の設定で `docker` を打つ実行器 */
export function createIsolatedDockerRunner(dir: string, env: NodeJS.ProcessEnv, home: string): CommandRunner {
  const envOf = isolatedDockerEnv(dir, env, home);
  return async (args, opts) => await createCommandRunner("docker", await envOf())(args, opts);
}

/** 専用の設定で `docker` を 2 つ打ち、先のものの出力を後のものへ流す実行器（検証環境のイメージの組み立て） */
export function createIsolatedDockerPipe(dir: string, env: NodeJS.ProcessEnv, home: string): PipeRunner {
  const envOf = isolatedDockerEnv(dir, env, home);
  return async (from, to, opts) => await createPipeRunner("docker", await envOf())(from, to, opts);
}

/** 専用の設定で `docker` を打ち、標準入出力を 1 つの流れとして返す（セッションのエディターの docker exec -i）。標準エラーは読まない */
export function createIsolatedDockerExec(dir: string, env: NodeJS.ProcessEnv, home: string): (args: readonly string[]) => Promise<EditorExec> {
  const envOf = isolatedDockerEnv(dir, env, home);
  return async (args) => {
    const child = spawn("docker", [...args], { env: await envOf(), stdio: ["pipe", "pipe", "ignore"] });
    child.stdin.on("error", () => undefined);
    const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
    stream.on("error", () => undefined);
    return { stream, kill: () => void child.kill("SIGKILL") };
  };
}
