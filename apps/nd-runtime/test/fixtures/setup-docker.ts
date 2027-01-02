import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner, StreamRunner } from "../../src/command.ts";
import { SECRETS_DIR } from "../../src/development-api.ts";
import type { World } from "../fake-cloud.ts";
import { bad, fakeDocker, ok } from "./fake-docker.ts";

// クラウドの自動設定の結合のテストが使う、偽の Docker。準備のコンテナだけは、この PC のディレクトリ 1 つで代え、中のコマンドを偽の aws と gcloud で本当に動かす。
// ほかのコンテナとイメージは fakeDocker が持つ

/** ページに出るコードと、ログインが書く認証の目印 */
export const LOGIN_CODE = "example-login-code-0123456789";
export const LOGIN_SECRET = "example-login-secret-marker";
const ACCOUNT = "123456789012";
const FAKE = stripTypeScriptTypes(readFileSync(new URL("../fake-cloud.ts", import.meta.url), "utf8"));

export type SetupDocker = ReturnType<typeof setupDocker>;
export function setupDocker() {
  const root = mkdtempSync(join(tmpdir(), "nd-setup-docker-"));
  const worldPath = join(root, "world.json");
  writeFileSync(join(root, "fake-cloud.mjs"), FAKE);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const cli of ["aws", "gcloud"]) writeFileSync(join(bin, cli), `#!/bin/sh\nexec '${process.execPath}' '${join(root, "fake-cloud.mjs")}' ${cli} "$@"\n`);
  writeFileSync(join(bin, "sleep"), "#!/bin/sh\nexit 0\n");
  for (const name of ["aws", "gcloud", "sleep"]) chmodSync(join(bin, name), 0o755);
  const world: World = {
    calls: [],
    signIn: { code: LOGIN_CODE, secret: LOGIN_SECRET },
    faults: {},
    aws: { account: ACCOUNT, providers: [], roles: [] },
    gcp: { number: ACCOUNT, id: "acme-prod", services: ["iam", "sts", "iamcredentials", "cloudresourcemanager"].map((name) => `${name}.googleapis.com`), pools: [], bindings: [], ancestors: {}, accounts: [] },
  };
  writeFileSync(worldPath, JSON.stringify(world));

  const base = fakeDocker();
  /** 起きている準備のコンテナの、メモリの上の置き場に当たるディレクトリ */
  const boxes = new Map<string, string>();
  const calls: (readonly string[])[] = [];
  /** 起こした準備のコンテナの引数 */
  const made: (readonly string[])[] = [];

  /** `docker exec` を、コンテナのディレクトリを HOME にして打つ */
  const start = (args: readonly string[]) => {
    const at = args.findIndex((arg) => boxes.has(arg));
    const home = boxes.get(args[at] ?? "");
    if (home === undefined) return null;
    const [command = "", ...rest] = args.slice(at + 1).map((arg) => arg.replaceAll(SECRETS_DIR, home));
    return spawn(command, rest, { env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, ND_FAKE_CLOUD: worldPath }, stdio: "pipe" });
  };
  const runner: CommandRunner = async (args, opts = {}) => {
    calls.push(args);
    const name = String(args[0] === "rm" ? args.at(-1) : args[args.indexOf("--name") + 1]);
    if (args[0] === "run" && args.includes("dev.nd-factory.role=cloud-setup")) {
      made.push(args);
      boxes.set(name, mkdtempSync(join(root, "box-")));
      return ok();
    }
    if (args[0] === "ps" && args.includes("label=dev.nd-factory.role=cloud-setup")) return ok([...boxes.keys()].join("\n"));
    if (args[0] === "rm" && name.startsWith("nd-cloud-")) {
      const home = boxes.get(name);
      if (home === undefined) return bad(1, `Error: No such container: ${name}`);
      boxes.delete(name);
      rmSync(home, { recursive: true, force: true });
      return ok();
    }
    if (args[0] !== "exec" || !args.some((arg) => arg.startsWith("nd-cloud-"))) return await base.runner(args, opts);
    // CLI を入れる所は、本物の配布元から取らない
    if (args.includes("/opt/nd-session/clis.sh")) return ok();
    const child = start(args);
    if (child === null) return bad(1, "Error: No such container");
    return await new Promise((resolve, reject) => {
      const out = { stdout: "", stderr: "" };
      for (const from of ["stdout", "stderr"] as const) {
        child[from].on("data", (chunk: Buffer) => {
          out[from] += chunk.toString("utf8");
          opts.onOutput?.(chunk.toString("utf8"));
        });
      }
      child.stdin.on("error", () => undefined);
      opts.signal?.addEventListener("abort", () => {
        child.kill("SIGKILL");
        reject(Object.assign(new Error("止めた"), { code: "ABORT_ERR" }));
      });
      child.on("close", (code) => resolve({ code: code ?? 1, ...out }));
      child.stdin.end(opts.input ?? "");
    });
  };
  const stream: StreamRunner = (args) => {
    calls.push(args);
    const child = start(args);
    if (child === null) throw new Error("コンテナが無い");
    child.stdin.on("error", () => undefined);
    return {
      onOutput: (listener) => {
        for (const from of [child.stdout, child.stderr]) from.on("data", (chunk: Buffer) => listener(chunk.toString("utf8")));
      },
      write: (text) => void child.stdin.write(text),
      kill: () => void child.kill("SIGKILL"),
      exited: new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1))),
    };
  };
  return {
    base,
    runner,
    stream,
    boxes,
    made,
    /** 打った `docker` の引数のすべて */
    calls,
    world: (): World => JSON.parse(readFileSync(worldPath, "utf8")) as World,
    change: (edit: (world: World) => void): void => {
      const now = JSON.parse(readFileSync(worldPath, "utf8")) as World;
      edit(now);
      writeFileSync(worldPath, JSON.stringify(now));
    },
    remove: (): void => rmSync(root, { recursive: true, force: true }),
  };
}
