import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { scriptPlaces } from "./container-files.ts";
import { placeFakeSleep } from "./fake-sleep.ts";
import { SES } from "./fake-docker.ts";
import { root } from "./session-root.ts";

/** 偽物の ndf で手順を続けて打つテストは、負荷の高い所で既定の 5 秒に収まらない */
export const SCRIPT_TIMEOUT = { timeout: 30_000 };

/** 人と話す会話の案内の 1 行目。`claude` の入口が、会話を見分けるのに使う */
export const talkGuide = async (): Promise<string> => {
  const text = await readFile(fileURLToPath(new URL("../../session/parts/guides/0100-base.sh", import.meta.url)), "utf8");
  return /^guide='(.+)$/m.exec(text)?.[1] ?? "";
};

/** 版を答え、打った引数を `name` に続けて出す、偽の nd ランタイムの配布物 */
export const RUNTIME_TEXT = (name: string): string => `const args = process.argv.slice(2);\nconsole.log(args[0] === "--version" ? "1" : ["${name}", ...args].join(" "));\n`;

/** 偽の gh と git で手順を打ち、終了コードを返す */
export const run = async (args: string[], gh: string, settings?: object, more: NodeJS.ProcessEnv = {}): Promise<number> => {
  const bin = join(root, "bin");
  await mkdir(join(root, "web", ".ndf"), { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "gh"), `#!/bin/sh\n[ "$1" = auth ] && exit 0\n${gh}\n`, { mode: 0o755 });
  await writeFile(join(bin, "git"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await placeFakeSleep(bin);
  if (settings !== undefined) await writeFile(join(root, "web", ".ndf", "release.json"), JSON.stringify(settings));
  const script = fileURLToPath(new URL("../../session/session.sh", import.meta.url));
  return await new Promise((resolve) => execFile("bash", [script, ...args], { env: { PATH: `${bin}:${env["PATH"] ?? ""}`, ND_WORK: root, ND_PROJECT: join(root, "project.json"), ...more } }, (error) => resolve(error === null ? 0 : Number(error.code))));
};

/** `given` は中継へ渡したままの引数、`args` はその案内を `claude` の入口が作り直した後の引数 */
export type Spawned = { given: string[]; args: string[]; limit: string; environment: Record<string, string | undefined> };

/** 中継が起動した `claude` の入口が、引数 `given` の案内を作り直した後の引数。案内のほかは変えない */
const guided = async (given: readonly string[], environment: Record<string, string | undefined>): Promise<string[]> => {
  const real = join(root, "bin", "claude-given");
  await writeFile(real, `#!/bin/bash\nprintf '%s\\0' "$@"\n`, { mode: 0o755 });
  const script = fileURLToPath(new URL("../../session/session.sh", import.meta.url));
  const at = given.indexOf("--append-system-prompt") + 1;
  const out = await new Promise<string>((resolve, reject) =>
    execFile("bash", [script, "claude", "claude", "--append-system-prompt", given[at] ?? ""], { env: { ...environment, ND_CLAUDE_REAL: real, ND_LANGUAGE: join(root, "none") } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))),
  );
  const args = out.split("\0");
  return given.with(at, args[args.indexOf("--append-system-prompt") + 1] ?? "");
};

/** 偽の ndf が残した、名前 `name` の中継へ渡した引数と運用上限と環境。立てていなければ null */
export const spawnedAs = async (name: string): Promise<Spawned | null> => {
  const read = async (what: string) => await readFile(join(root, `${name}-${what}`), "utf8");
  const args = await read("spawned").catch(() => null);
  if (args === null) return null;
  const given = args.split("\0").slice(0, -1);
  const environment = Object.fromEntries((await read("environment")).split("\0").filter((line) => line !== "").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  return { given, args: await guided(given, environment), limit: await read("limit"), environment };
};

/** 中継を立てる偽の ndf。立てた名前の順と、名前ごとの引数・運用上限（`NDF_CONTEXT_LIMIT`）・環境を残し、オーガナイザーなら hook の代わりにセッションファイルを書く。
 * 運用上限を渡されなければ、本物の tmux と同じく、サーバーを最初に立てた起動の値を引き継ぐ */
export const relaySpawn = (): string => `"relay spawn") shift 2; echo "$2" >> "${root}/order"; [ -e "${root}/server-limit" ] || printf '%s' "$NDF_CONTEXT_LIMIT" > "${root}/server-limit"; printf '%s' "\${NDF_CONTEXT_LIMIT:-$(cat "${root}/server-limit")}" > "${root}/$2-limit"; printf '%s\\0' "$@" > "${root}/$2-spawned"; env -0 > "${root}/$2-environment"; [ "$2" != session ] || { mkdir -p "${root}/${SES}/sessions"; echo '{"role":"organizer"}' > "${root}/${SES}/sessions/a.json"; } ;;`;

/** 版 `version` を答える偽の CLI で start を打ち、中継へ渡した引数と運用上限（`NDF_CONTEXT_LIMIT`）を返す */
export const spawned = async ({ more = [], vars = {}, path = "", version = "12.7.0", claude = { projects: { [join(root, "web")]: { hasTrustDialogAccepted: true } } } }: { more?: readonly string[]; vars?: Record<string, string>; path?: string; version?: string; claude?: object } = {}): Promise<Spawned> => {
  const bin = join(root, "bin");
  for (const dir of [join(root, "web"), join(root, ".nd"), bin]) await mkdir(dir, { recursive: true });
  await writeFile(join(root, ".claude.json"), JSON.stringify(claude));
  // 起動の代わりに引数を残し、hook の代わりにセッションファイルを書く
  const ndf = `#!/bin/sh
case "$1 $2" in
"--version ") echo "ndf ${version}" ;;
${relaySpawn()}
"relay account") echo '{"items":[{}]}' ;;
"relay ls") echo '{"items":[]}' ;;
*) echo '{"metrics":{}}' ;;
esac
`;
  await writeFile(join(bin, "ndf"), ndf, { mode: 0o755 });
  for (const name of ["sh", "node"]) await writeFile(join(bin, name), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
  const script = fileURLToPath(new URL("../../session/session.sh", import.meta.url));
  const code = await new Promise((resolve) =>
    execFile("bash", [script, "start", SES, "acme/web", ...more], { env: { PATH: `${bin}:${path}:${env["PATH"] ?? ""}`, HOME: root, ...scriptPlaces(root), ND_WORK: root, ND_PROJECT: join(root, "project.json"), ND_RELAY: root, ND_SECRETS: join(root, "none"), ...vars } }, (error) => resolve(error === null ? 0 : error.code)),
  );
  expect(code).toBe(0);
  return (await spawnedAs("session")) as Spawned;
};
