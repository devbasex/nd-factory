import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCommandRunner } from "../src/command.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createSessionManager } from "../src/session-manager.ts";

// 停止が済んだ後、セッションのコンテナの中で計画・ndf run・バトラーのどれも動いていないこと（#1602。session-containers.md の「指示と知らせ」）。
// 本物のセッションのイメージのコンテナに、計画（スーパーバイザー）・キューの外の ndf run・バトラーに見立てた常駐のプロセスを起こし、
// 本物の nd ランタイムの停止の手順（createSessionManager の stop。session.sh の stop と docker stop）を本物の Docker で打つ。
// 打つにはセッションのイメージ（ND_SESSION_IMAGE か、手元の nd-session:* の新しいもの）と Docker が要る

const MACHINE = "mch_00000000-0000-7000-8000-0000000000aa";
const SESSION = `ses_00000000-0000-7000-8000-${randomBytes(6).toString("hex")}`;
const TEAM = "team_00000000-0000-7000-8000-000000000001";
const NAMES = sessionNames(SESSION, MACHINE);
// コンテナの中の常駐の見立て。名前でプロセスの一覧から探す
const RESIDENTS = ["nd-it-supervisor", "nd-it-ndf-run", "nd-it-butler"] as const;

function docker(args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync("docker", [...args], { encoding: "utf8", timeout: 120_000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function must(args: readonly string[]): string {
  const result = docker(args);
  if (result.status !== 0) throw new Error(`docker ${args[0] ?? ""} が失敗した: ${result.stderr}`);
  return result.stdout;
}

/** 試すセッションのイメージ */
function sessionImage(): string {
  const image = process.env["ND_SESSION_IMAGE"] ?? must(["images", "nd-session", "--format", "{{.Repository}}:{{.Tag}}"]).split("\n").find((line) => line.trim() !== "");
  if (image === undefined) throw new Error("セッションのイメージが無い。nd ランタイムでセッションを 1 度始めるか、ND_SESSION_IMAGE を渡す");
  return image;
}

/** コンテナの中で動いているプロセスのコマンド行の一覧（/proc から読む）。止まっていて中で何も打てなければ null */
const processesIn = (container: string): string | null => {
  const result = docker(["exec", container, "bash", "-c", 'for f in /proc/[0-9]*/cmdline; do tr "\\0" " " < "$f"; echo; done 2>/dev/null']);
  return result.status === 0 ? result.stdout : null;
};

describe("停止の後に、コンテナの中で何も動いていない（#1602）", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-stop-it-"));
    // nd ランタイムが作るのと同じ名前とラベル（自分が作ったセッションのコンテナとして見分ける）
    must(["run", "-d", "--init", "--name", NAMES.container, "--label", `dev.nd-factory.machine=${MACHINE}`, "--label", `dev.nd-factory.session=${SESSION}`, "--label", "dev.nd-factory.role=session", "--entrypoint", "sleep", sessionImage(), "infinity"]);
    for (const name of RESIDENTS) must(["exec", "-d", NAMES.container, "bash", "-c", `exec -a ${name} sleep 86400`]);
  });

  afterAll(async () => {
    docker(["rm", "-f", NAMES.container]);
    docker(["volume", "rm", "-f", NAMES.work]);
    await rm(dir, { recursive: true, force: true });
  });

  it("停止の指示を終えたら止まった知らせを出し、計画・ndf run・バトラーの見立てを含め、コンテナの中のプロセスが 1 つも残らない", async () => {
    // 止める前は、常駐の見立てがすべて動いている
    const before = processesIn(NAMES.container);
    for (const name of RESIDENTS) expect(before).toContain(name);

    const problems: string[] = [];
    const manager = createSessionManager({
      dir,
      machineId: MACHINE,
      docker: createCommandRunner("docker"),
      collectorName: "nd-relay-collector",
      bundlePath: join(dir, "nd-runtime.mjs"),
      jobs: { place_documents: async () => true, renew_cloud_tokens: async () => true },
      receiveSecrets: async () => [],
      receiveCloudTokens: async () => false,
      receiveHandoff: async () => null,
      forgetCloudTokens: () => undefined,
      deliverSettings: async () => undefined,
      onReport: () => undefined,
      onProblem: (reason) => problems.push(reason),
      onOutOfMemory: () => undefined,
    });
    manager.accept([{ session_id: SESSION, generation: 2, kind: "stop", repository: "acme/web", branch: null, confirmed: null, team_id: TEAM }], [TEAM]);
    await manager.idle();

    expect(manager.reports().map(({ kind }) => kind)).toEqual(["stopped"]);
    expect(must(["inspect", "--format", "{{.State.Running}}", NAMES.container]).trim()).toBe("false");
    // 止まったコンテナでは、中で何も打てない（中で動くものが無い）
    expect(processesIn(NAMES.container)).toBeNull();
    // nd ランタイムが知らせるのは、止まった状態である
    expect((await manager.state()).sessions).toContainEqual({ session_id: SESSION, state: "stopped" });
  }, 300_000);
});
