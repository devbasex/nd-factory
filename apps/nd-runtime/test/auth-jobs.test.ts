import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CHANNEL_PROTOCOL, type SessionJobs } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { containerMain } from "../src/container-main.ts";
import { createRuntimeContainer, type RuntimeContainer } from "../src/runtime-container.ts";
import { sessionNames } from "../src/session-containers.ts";
import { createRelayFileReader } from "../src/session-handoffs.ts";
import { type SessionFiles, sessionImageTags } from "../src/session-image.ts";
import { createSessionJobs, delegateJobs } from "../src/session-jobs.ts";
import { sha256Hex } from "../src/tail.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets, speaking } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// 認証と文書の範囲の仕事（#2914）。偽の Docker の中で本物のコンテナの部分を動かし、本体の中の実装と同じ結果になることを確かめる

const CONSULTATION = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const DEVELOPMENT = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const PART = "// コンテナの部分\n";
const NOW = Date.parse("2026-12-27T00:00:00Z");
const TOKEN = "acme-cloud-token-1";
const TOKENS = { expires_at: "2026-12-27T01:00:00.000Z", aws: { token: TOKEN, role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: CONSULTATION } };
const PLACE = { web_origin: "https://nd.example.com", team_id: "team_01890a5d-ac96-774b-bcce-0000000000d1", project_id: "prj_01890a5d-ac96-774b-bcce-0000000000c1", github_repo: "acme/shared" };
const DIFF = { commit: "a".repeat(40), base: null, behind: false, files: [{ path: "support/theme.md", change: "added", patch: "@@ -0,0 +1 @@\n+# 問い合わせ\n" }] } as const;
const NOTE = { handoffs: [{ repository: "acme/web", name: "a", purpose: null, written_at: null, body: "本文\n" }], too_large: 1 };
const FILES = { "base.Dockerfile": "FROM a", Dockerfile: "FROM b", "project.Dockerfile": "FROM c", "clis.sh": "clis", "kiro.sh": "kiro", "gwscli.sh": "gwscli", "nd-connect.sh": "nd-connect", "session.sh": "手順", "tmux.conf": "tmux", "google-files.md": "google", "nd-relay-container-setup.sh": "relay" } satisfies SessionFiles;
const COMMON = sessionImageTags(FILES).session;
const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const labelsOf = (session: string, role: string) => ({ "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": session, "dev.nd-factory.role": role });
const containerOf = (session: string) => sessionNames(session, MACHINE_ID).container;

type Call = { readonly args: readonly string[]; readonly input: string | undefined };
let root: string;
let relay: string;
let part: FakePartDocker;
let container: RuntimeContainer;
/** 本体が打った、通り道の開け閉めのほかの `docker` */
let calls: Call[];
/** 通り道に流れた行（両方の向き） */
let channel: string;
/** 本体の中の実装が行った回数 */
let localWorks: number;
let imagePresent: boolean;
/** セッションのコンテナの中の手順の前に行うこと */
let beforeStep: () => void;
let jobs: SessionJobs;
let local: SessionJobs;

const docker: CommandRunner = async (args, opts) => {
  const [first, second] = args;
  const name = String(args.at(-1));
  const labels = part.containers.get(name)?.labels;
  if (first === "container" && !args.includes("--format") && labels !== undefined) return ok(JSON.stringify([{ Config: { Labels: labels }, Image: "sha256:今" }]));
  if (first === "volume") return ok(JSON.stringify([{ Labels: labelsOf(CONSULTATION, "volume") }]));
  if (first === "image") return imagePresent ? ok() : { code: 1, stdout: "", stderr: "No such image" };
  if (first === "exec" && second === "nd-runtime" && args[2] === "cat") return { code: 1, stdout: "", stderr: "通り道を使う間は、本体から読まない" };
  const inSession = first === "exec" && args.some((arg) => arg.startsWith("id-"));
  if (!inSession && !args.includes("consult-diff")) return await part.run(args, opts);
  calls.push({ args, input: opts?.input });
  beforeStep();
  return ok(args.includes("consult-diff") ? JSON.stringify({ ...DIFF, files: DIFF.files.map((file) => ({ ...file, cut: false })) }) : "");
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-auth-jobs-"));
  relay = join(root, "nd-relay");
  await mkdir(join(relay, CONSULTATION), { recursive: true });
  await writeFile(join(relay, CONSULTATION, "handoffs.json"), JSON.stringify(NOTE));
  part = fakePartDocker(relay);
  part.containers.set(containerOf(CONSULTATION), { running: true, labels: { ...labelsOf(CONSULTATION, "session"), "dev.nd-factory.consult-repo": "acme/notes", "dev.nd-factory.consult-branch": "notes" }, image: "x" });
  part.containers.set(containerOf(DEVELOPMENT), { running: true, labels: labelsOf(DEVELOPMENT, "session"), image: "x" });
  part.agent = async ({ stdin, stdout, scriptPath }) => {
    stdin.on("data", (chunk: Buffer) => (channel += chunk.toString()));
    stdout.on("data", (chunk: Buffer) => (channel += chunk.toString()));
    return await containerMain(["agent"], { stdin, stdout, scriptPath, relayRoot: relay, stateRoot: `${relay}-state` });
  };
  [calls, channel, localWorks, imagePresent, beforeStep] = [[], "", 0, true, () => undefined];
  const values = { receivedCloudTokens: () => TOKENS } as never;
  container = await createRuntimeContainer({
    dir: root,
    machineId: MACHINE_ID,
    version: "2026.1227.900",
    image: "node:24.0.0-alpine",
    docker,
    exec: part.exec,
    maskOf: async () => null,
    ...noOperationTargets,
    sessionParts: { ...noOperationTargets.sessionParts, containersAllowed: () => true, files: async () => FILES, values: () => values },
    startable: async () => true,
    inUse: () => false,
    removeCollector: async () => undefined,
    restoreCollector: async () => undefined,
    now: () => NOW,
    log: () => undefined,
  });
  // 本体は、収集コンテナの `cat` で読む
  const cat: CommandRunner = async (args) => (args.at(-1) === `/nd-relay/${CONSULTATION}/handoffs.json` ? ok(JSON.stringify(NOTE)) : { code: 1, stdout: "", stderr: "" });
  const noRunner = (): CommandRunner => () => Promise.reject(new Error("使わない"));
  const made = createSessionJobs({ runnerOf: noRunner, maskedRunnerOf: noRunner, sharedRunnerOf: noRunner, operate: async (operation) => await container.operate(operation), readRelayFile: createRelayFileReader(cat, () => "nd-relay-collector") });
  local = new Proxy(made, {
    get: (target, name: keyof SessionJobs) => {
      localWorks += 1;
      return target[name];
    },
  });
  jobs = delegateJobs(container, local);
});
afterEach(async () => {
  container.close();
  await rm(root, { recursive: true, force: true });
});

const open = async (): Promise<void> => {
  await container.update({ version: "2026.1227.901", sha256: sha256Hex(PART), protocol: CHANNEL_PROTOCOL }, true, async () => Buffer.from(PART));
  await container.keep();
  expect(container.open()).toBe(true);
};
const session_id = CONSULTATION;
const doAll = async (from: SessionJobs) => ({
  handoffs: await from.read_handoffs({ session_id }),
  noHandoffs: await from.read_handoffs({ session_id: DEVELOPMENT }),
  placed: await from.place_documents({ session_id, place: PLACE }),
  removed: await from.place_documents({ session_id, place: null }),
  diff: await from.read_consultation_diff({ session_id }),
  noDiff: await from.read_consultation_diff({ session_id: DEVELOPMENT }),
  renewed: await from.renew_cloud_tokens({ session_id, tokens: "received" }),
  emptied: await from.renew_cloud_tokens({ session_id, tokens: "none" }),
});
const EXPECTED = {
  handoffs: { handoffs: [{ ...NOTE.handoffs[0], sha256: sha256Hex("本文\n") }], too_large: 1, complete: false },
  noHandoffs: null,
  placed: 0,
  removed: 0,
  diff: { diff: { ...DIFF, complete: true } },
  noDiff: null,
  renewed: true,
  emptied: true,
};

describe("コンテナの部分へ任せる", () => {
  it("引継ぎ文書・共有文書・相談の差分・証明の入れ替えを、本体の中の実装と同じ結果と同じ `docker` で行う", async () => {
    expect(await doAll(local)).toEqual(EXPECTED);
    const direct = calls;
    [calls, localWorks] = [[], 0];
    await open();
    expect(await doAll(jobs)).toEqual(EXPECTED);
    expect(localWorks).toBe(0);
    expect(calls).toEqual(direct);
    const target = `id-${containerOf(session_id)}`;
    expect(calls.map(({ args }) => args.slice(0, 5))).toEqual([
      ["exec", "--interactive", "--user", "0", target],
      ["exec", "--interactive", "--user", "0", target],
      ["run", "--rm", "--init", "--label", `dev.nd-factory.machine=${MACHINE_ID}`],
      ["exec", "--interactive", "--user", "node", target],
      ["exec", "--interactive", "--user", "node", target],
    ]);
    expect(calls[2]!.args.slice(-6)).toEqual([COMMON, "bash", "/opt/nd-session/session.sh", "consult-diff", "acme/notes", "notes"]);
    expect(calls.slice(3).map(({ args, input }) => [args.slice(-2), input])).toEqual([[["cloud", "write"], JSON.stringify(TOKENS)], [["cloud", "empty"], ""]]);
  });

  it("証明の値は通り道を流れず、コンテナの部分には Docker のソケットも端末キーの置き場もネットワークも無い。動いているセッションを止めない", async () => {
    await open();
    await doAll(jobs);
    expect(channel).toContain('"session_cloud_tokens_renew"');
    expect(channel).not.toContain(TOKEN);
    const [created] = part.calls.filter(([command]) => command === "run");
    const line = created!.join(" ");
    expect(line).toContain("--network none");
    expect(created!.filter((_, i) => created![i - 1] === "--mount")).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    for (const word of ["docker.sock", "DOCKER_HOST", root, dirname(root)]) expect(line).not.toContain(word);
    for (const args of [...part.calls, ...calls.map((call) => call.args)]) {
      if (["stop", "kill", "rm", "restart"].includes(args[0]!)) expect(args.join(" ")).not.toContain(containerOf(CONSULTATION));
    }
    expect(part.containers.has(containerOf(CONSULTATION))).toBe(true);
  });

  it("写しがリンクか大きすぎれば読まない。ほかのセッションの写しへ向けられても渡さない", async () => {
    await open();
    await mkdir(join(relay, DEVELOPMENT));
    await symlink(join(relay, CONSULTATION, "handoffs.json"), join(relay, DEVELOPMENT, "handoffs.json"));
    expect(await jobs.read_handoffs({ session_id: DEVELOPMENT })).toBeNull();
    await rm(join(relay, DEVELOPMENT), { recursive: true });
    await symlink(join(relay, CONSULTATION), join(relay, DEVELOPMENT));
    expect(await jobs.read_handoffs({ session_id: DEVELOPMENT })).toBeNull();
    await writeFile(join(relay, CONSULTATION, "handoffs.json"), JSON.stringify(NOTE) + " ".repeat(9 * 1_048_576));
    expect(await jobs.read_handoffs({ session_id })).toBeNull();
    expect(container.open()).toBe(true);
  });

  it("共通のイメージがまだ無ければ、差分の一時のコンテナを動かさず、読めなかったことにする", async () => {
    await open();
    imagePresent = false;
    expect(await jobs.read_consultation_diff({ session_id })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("このマシンのセッションでなければ断られ、置けなかったことにする。通り道は開いたまま", async () => {
    await open();
    part.containers.get(containerOf(CONSULTATION))!.labels["dev.nd-factory.machine"] = "mch_other";
    expect(await jobs.place_documents({ session_id, place: PLACE })).toBeNull();
    expect(await jobs.renew_cloud_tokens({ session_id, tokens: "received" })).toBe(false);
    expect(calls).toEqual([]);
    expect(container.open()).toBe(true);
  });
});

describe("本体の中の実装へ戻る", () => {
  it("通り道が開く前と、この仕事を名乗らないコンテナの部分では、本体が同じ結果で行う", async () => {
    expect(await doAll(jobs)).toEqual(EXPECTED);
    const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
    part.agent = speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL - 1, jobs: ["read_queue"] } }], sha256Hex, empty);
    await open();
    localWorks = 0;
    expect(await doAll(jobs)).toEqual(EXPECTED);
    expect(localWorks).toBe(Object.keys(EXPECTED).length);
    expect(container.open()).toBe(true);
  });

  it.each([
    ["place_documents", (from: SessionJobs) => from.place_documents({ session_id, place: PLACE }), EXPECTED.placed],
    ["read_consultation_diff", (from: SessionJobs) => from.read_consultation_diff({ session_id }), EXPECTED.diff],
    ["renew_cloud_tokens", (from: SessionJobs) => from.renew_cloud_tokens({ session_id, tokens: "received" }), EXPECTED.renewed],
  ] as const)("%s の途中で通り道が切れたら、本体でやり直す", async (_, work, expected) => {
    await open();
    beforeStep = () => {
      beforeStep = () => undefined;
      part.cut();
    };
    expect(await work(jobs)).toEqual(expected);
    expect(localWorks).toBe(1);
    expect(calls).toHaveLength(2);
  });
});
