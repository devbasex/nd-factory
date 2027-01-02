import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptsProtocol, CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { DockerOperationDeps, SessionOperationParts } from "../src/docker-operations/area.ts";
import { createExecStreams } from "../src/docker-operations/streams.ts";
import { runDockerOperation } from "../src/docker-operations.ts";
import { type LocalOperate, SessionFailure, sessionNames, sidecarMemory, Stalled } from "../src/session-containers.ts";
import { type SessionFiles, sessionImageTags, SIDECAR_IMAGE } from "../src/session-image.ts";
import { createSessionHost } from "../src/session-manager/host.ts";
import { maskOf, type SessionValues } from "../src/session-secrets.ts";
import { createStatusReads } from "../src/session-status.ts";
import { noOperationTargets } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";

// セッションのコンテナの範囲の、Docker の決めた操作（#2918）。イメージ・マウント・権限・置き場を引数で選べず、値を引数にも結果にも載せない

const OWN = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const TAKEN = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const PLUGIN = { name: "demo", repository: "acme/skills", path: "demo", commit_sha: "0123456789abcdef0123456789abcdef01234567" };
const NEW = "ses_01890a5d-ac96-774b-bcce-0000000000a3";
const PROJECT = "prj_01890a5d-ac96-774b-bcce-0000000000c1";
const DIGEST = "0123456789ab";
const VALUE = "作り物のシークレットの値";
const TOKEN = "作り物のクラウドの証明";
const FILES = { "base.Dockerfile": "FROM a", Dockerfile: "FROM b", "project.Dockerfile": "FROM c", "clis.sh": "clis", "kiro.sh": "kiro", "gwscli.sh": "gwscli", "nd-connect.sh": "nd-connect", "session.sh": "手順", "tmux.conf": "tmux", "google-files.md": "google", "nd-relay-container-setup.sh": "relay" } satisfies SessionFiles;
const COMMON = sessionImageTags(FILES).session;
const namesOf = (id: string) => sessionNames(id, MACHINE_ID);
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-session-operations-"));
  await writeFile(join(dir, "nd-runtime.mjs"), "// 配布物");
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

type Call = { readonly args: readonly string[]; readonly input: string | undefined };

/** 偽の Docker。コンテナとボリュームのラベルだけを持つ。`answer` は、打ったコマンドの答えを替える */
const setup = (over: Partial<SessionOperationParts> = {}, answer: (args: readonly string[], opts: Parameters<CommandRunner>[1]) => CommandResult | undefined = () => undefined) => {
  const labelsOf = (machine: string, session: string, role: string) => ({ "dev.nd-factory.machine": machine, "dev.nd-factory.session": session, "dev.nd-factory.role": role });
  const own = namesOf(OWN);
  const taken = namesOf(TAKEN);
  const containers = new Map<string, Record<string, string>>([
    [own.container, { ...labelsOf(MACHINE_ID, OWN, "session"), "dev.nd-factory.consult-repo": "acme/notes", "dev.nd-factory.consult-branch": "notes" }],
    [own.sidecar, labelsOf(MACHINE_ID, OWN, "docker")],
    [taken.container, labelsOf("mch_other", TAKEN, "session")],
    [taken.sidecar, labelsOf("mch_other", TAKEN, "docker")],
  ]);
  const volumes = new Map([
    [own.auth, labelsOf(MACHINE_ID, "shared", "auth")],
    ...[own.work, own.images, own.exchange].map((name) => [name, labelsOf(MACHINE_ID, OWN, "volume")] as const),
    ...[taken.work, taken.images, taken.exchange].map((name) => [name, labelsOf("mch_other", TAKEN, "volume")] as const),
  ]);
  const calls: Call[] = [];
  const docker: CommandRunner = async (args, opts) => {
    calls.push({ args, input: opts?.input });
    const replaced = answer(args, opts);
    if (replaced !== undefined) return replaced;
    const [first, second] = args;
    const name = String(args.at(-1));
    if (second === "inspect" && (first === "container" || first === "volume")) {
      const labels = (first === "container" ? containers : volumes).get(name);
      if (labels === undefined) return { code: 1, stdout: "", stderr: `Error: No such ${first}: ${name}` };
      if (args.includes("--format")) return ok(`id-${name} ${labels["dev.nd-factory.machine"]} ${labels["dev.nd-factory.role"]}\n`);
      return ok(JSON.stringify([first === "container" ? { Config: { Labels: labels }, Image: "sha256:今のコンテナ" } : { Labels: labels }]));
    }
    if (first === "volume" && second === "create") volumes.set(name, labelsOf(MACHINE_ID, args.find((a) => a.startsWith("dev.nd-factory.session="))?.split("=")[1] ?? "", "volume"));
    return ok(args.includes("{{.Id}}") ? "sha256:共通\n" : "");
  };
  const placed: string[] = [];
  const masked: string[] = [];
  const values: SessionValues = {
    takeSecrets: async (_session, selected) => {
      if (selected) masked.push(VALUE);
      return selected ? [{ name: "AWS_CONFIG_FILE", value: VALUE, file: true }] as never : [];
    },
    takeGivenSecrets: async () => {
      masked.push(VALUE);
      return { secrets: [{ name: "AWS_CONFIG_FILE", value: VALUE, file: true }] as never, revision: 3 };
    },
    secretsPlaced: (sessionId) => placed.push(sessionId),
    takeCloudTokens: async () => true,
    receivedCloudTokens: () => ({ token: TOKEN }) as never,
    missionApi: () => "https://nd.example.com",
  };
  const signal = new AbortController().signal;
  const deps: DockerOperationDeps = {
    ...noOperationTargets,
    docker,
    machineId: MACHINE_ID,
    maskOf: async () => maskOf(masked),
    statuses: createStatusReads(),
    streams: createExecStreams(() => Promise.reject(new Error("使わない")), signal),
    signal,
    sessionParts: { containersAllowed: () => true, dir, bundlePath: join(dir, "nd-runtime.mjs"), collectorName: "nd-collector", files: async () => FILES, published: null, values: () => values, instructionParts: () => ({ stopOutput: () => undefined }) as never, ...over },
  };
  /** コンテナかイメージかボリュームを変える呼び出し */
  const changes = (): (readonly string[])[] => calls.map(({ args }) => args).filter(([first, second]) => !(second === "inspect" || first === "info"));
  return { calls, changes, placed, run: async (params: unknown, watch: Partial<Pick<DockerOperationDeps, "onOutput" | "masksLater" | "maskOf">> = {}) => await runDockerOperation({ ...deps, ...watch }, params) };
};

const create = (over: object = {}) => ({ name: "session_container_create", session_id: OWN, repository: "acme/web", branch: null, kind: "development", secrets: false, project_image: null, ...over });
const task = (kind: string, over: object = {}) => ({ name: "one_off_run", task: { kind, ...over } });
const session = { session_id: OWN };
const received = { ...session, generation: 2 };

const TASKS = [
  task("session_init", session),
  task("repository_access", { repository: "acme/web" }),
  task("project_dockerfile", { repository: "acme/web" }),
  task("fresh_work", session),
  task("share_work", { ...session, narrow_ids: true }),
  task("id_range"),
  task("unsaved_work", session),
  task("consult_material", { ...session, project_id: PROJECT, repository: "acme/web", primary: true, branch: null, since: "2026-12-01", doc_paths: ["docs"] }),
  task("consult_materials", { ...session, project_ids: [PROJECT] }),
  task("consult_diff", session),
  task("consult_issue", { handover: { repository: "acme/web", private: true, texts: { issues: [{ title: "題", body: "文" }], mvv: null } } }),
  task("forget_relay", session),
  task("project_image_check", { image: DIGEST }),
];
const CREATES = [create(), create({ kind: "mission", branch: `mission/${OWN}`, secrets: true }), create({ kind: "theme_talk", project_image: { image: DIGEST, dockerfile: DIGEST } }), { name: "sidecar_create", ...session }];
const STARTS = [...CREATES, { name: "session_part_start", ...session, part: "session" }, { name: "session_part_start", ...session, part: "sidecar" }, { name: "session_part_unpause", ...session, part: "session" }, { name: "session_part_unpause", ...session, part: "sidecar" }, ...TASKS];
const step = (value: object) => ({ name: "session_step_run", ...session, step: value });
const nameOf = (params: object): string => JSON.stringify(params).slice(0, 90);

describe("コンテナを作る・始める操作", () => {
  it.each([...CREATES, ...TASKS].map((params) => [nameOf(params), params] as const))("%s は、本体のひな形で作り、ホストのパスと Docker のソケットをマウントしない", async (_, params) => {
    const { changes, run } = setup();
    expect(await run(params)).toMatchObject({ code: 0 });
    const args = changes().at(-1)!;
    expect(["create", "run"]).toContain(args[0]);
    const own = namesOf(OWN);
    for (const [i, arg] of args.entries()) {
      if (args[i - 1] === "--mount") expect([own.work, own.images, own.exchange, own.auth, "nd-relay"]).toContain(/^type=volume,src=([^,]+),/.exec(arg)?.[1]);
    }
    expect(args.filter((arg) => /^(?:-v|--volume|--privileged|--cap-add|--pid|--userns)(?:=|$)/.test(arg))).toEqual([]);
    expect(args.filter((arg) => [COMMON, `nd-project:${DIGEST}`, SIDECAR_IMAGE, "sha256:今のコンテナ"].includes(arg))).toHaveLength(1);
  });

  it("セッションのコンテナは、能力を持たず、自分のマシンとセッションのラベルを付け、共通のイメージから作る", async () => {
    const { changes, run } = setup();
    await run(create());
    const args = changes().at(-1)!;
    expect(args.join(" ")).toContain("--cap-drop ALL --security-opt no-new-privileges");
    expect(args).toEqual(expect.arrayContaining([`dev.nd-factory.machine=${MACHINE_ID}`, `dev.nd-factory.session=${OWN}`, "dev.nd-factory.role=session"]));
    expect(args).not.toContain("--user");
    expect(args.at(-1)).toBe(COMMON);
  });

  it("作業場所が無ければ自分のラベルで作り、ほかの登録のボリュームとコンテナは使わない", async () => {
    const { changes, run } = setup();
    await run(create({ session_id: NEW }));
    expect(changes()[0]).toEqual(["volume", "create", "--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", `dev.nd-factory.session=${NEW}`, "--label", "dev.nd-factory.role=volume", namesOf(NEW).work]);

    const other = setup();
    expect(await other.run(create({ session_id: TAKEN }))).toMatchObject({ error: "name_taken" });
    expect(await other.run(task("share_work", { session_id: TAKEN, narrow_ids: false }))).toMatchObject({ error: "name_taken" });
    expect(await other.run({ name: "session_volume_remove", session_id: TAKEN, volume: "work" })).toMatchObject({ error: "name_taken" });
    for (const name of ["session_part_start", "session_part_stop", "session_part_remove", "session_part_pause", "session_part_unpause"]) await expect(other.run({ name, session_id: TAKEN, part: "sidecar" })).rejects.toMatchObject({ code: -32602 });
    expect(other.changes()).toEqual([]);
  });

  it.each(STARTS.map((params) => [nameOf(params), params] as const))("%s は、通常のコンテナを動かせない間は断る", async (_, params) => {
    const { changes, run } = setup({ containersAllowed: () => false });
    expect(await run(params)).toEqual({ error: "storage_reserving", text: "" });
    expect(changes()).toEqual([]);
  });

  it("GitHub のログインを渡す一時のコンテナには作業場所を、作業場所を渡すものにはログインもネットワークも渡さない", async () => {
    const { changes, run } = setup();
    for (const params of TASKS) await run(params);
    for (const args of changes().filter(([first]) => first === "run")) {
      const line = args.join(" ");
      if (line.includes(`src=${namesOf(OWN).work},`)) expect(line).toContain("--network none");
      if (line.includes(`src=${namesOf(OWN).work},`)) expect(line).not.toContain(namesOf(OWN).auth);
    }
  });

  it("凍らせる・戻す操作は、確かめたコンテナの ID で打つ", async () => {
    const { changes, run } = setup();
    await run({ name: "session_part_pause", ...session, part: "session" });
    await run({ name: "session_part_unpause", ...session, part: "sidecar" });
    expect(changes()).toEqual([["pause", `id-${namesOf(OWN).container}`], ["unpause", `id-${namesOf(OWN).sidecar}`]]);
  });

  it("止める・消す操作は、確かめたコンテナの ID で打つ", async () => {
    const { changes, run } = setup();
    await run({ name: "session_part_stop", ...session, part: "sidecar" });
    await run({ name: "session_part_remove", ...session, part: "session" });
    await run({ name: "session_volume_remove", ...session, volume: "work" });
    expect(await run({ name: "session_volume_remove", session_id: NEW, volume: "work" })).toMatchObject({ code: 0 });
    expect(changes()).toEqual([["stop", `id-${namesOf(OWN).sidecar}`], ["rm", "--force", `id-${namesOf(OWN).container}`], ["volume", "rm", namesOf(OWN).work]]);
  });
});

it.each([
  ["イメージ", create({ image: "alpine" })],
  ["ほかの名前のイメージ", create({ project_image: { image: "alpine:latest", dockerfile: DIGEST } })],
  ["マウント", create({ mounts: ["/:/host"] })],
  ["権限", create({ privileged: true })],
  ["ラベル", create({ labels: ["dev.nd-factory.role=runtime"] })],
  ["ボリュームの名前", create({ session_id: "ses_x,src=/" })],
  ["サイドカーの引数", { name: "sidecar_create", ...session, device: "/dev/sda" }],
  ["一時のコンテナの、決まったもののほかの仕事", task("shell", { command: "sh" })],
  ["相談の差分のリポジトリ", task("consult_diff", { ...session, repository: "acme/other", branch: null })],
  ["一時のコンテナの利用者", task("unsaved_work", { ...session, user: "0" })],
  ["組み立てのタグ", { name: "session_image_build", layer: "session", timeout_ms: 1_000, tag: "node:alpine" }],
  ["組み立ての追加の権限", { name: "project_image_build", image: DIGEST, dockerfile: "FROM a", timeout_ms: 1_000, allow: "security.insecure" }],
  ["セッションの決まりに合わない Dockerfile", { name: "project_image_build", image: DIGEST, dockerfile: "FROM alpine", timeout_ms: 1_000 }],
  ["ファイルの置き場", { name: "session_file_place", ...session, file: "/etc/passwd", text: "x" }],
  ["ファイルの置き場のパス", { name: "session_file_place", ...session, file: "numbers", path: "/etc/passwd", text: "x" }],
  ["本体が持つファイルの中身", { name: "session_bundle_place", ...session, bundle: "script", text: "x" }],
  ["承認の証拠の配置", { name: "session_bundle_place", ...session, bundle: "approval_evidence" }],
  ["管理者で打つコマンド", { name: "session_clis_update", ...session, clis: ["; id"] }],
  ["管理者での実行", { name: "session_exec", ...session, command: "id", args: [], timeout_ms: 1_000, user: "0" }],
  ["シークレットの値", { name: "session_secrets_place", ...received, selected: true, secrets: [{ name: "A", value: "b" }] }],
  ["渡す名前の形でないプラグイン", { name: "session_plugin_place", ...session, plugin: { ...PLUGIN, name: "../demo" }, pack: "UEFDSw==" }],
  ["手順でないコマンド", step({ kind: "shell", command: "sh" })],
  ["手順を打つ利用者", { ...step({ kind: "update_ndf" }), user: "0" }],
  ["オプションの形のリポジトリの手順", step({ kind: "run", repository: "--privileged", issue: 1 })],
  ["ほかのマシンのコンテナでの手順", { ...step({ kind: "update_ndf" }), session_id: TAKEN }],
  ["ほかのマシンのコンテナの hook", { name: "session_hook_replace", session_id: TAKEN }],
  ["ほかのマシンのサイドカーの出力", { name: "sidecar_log_read", session_id: TAKEN }],
  ["読むイメージの名前", { name: "image_find", image: "node:alpine" }],
  ["収集コンテナの名前", { name: "collector_remove", container: "web" }],
  ["ほかのマシンのコンテナへのプラグイン", { name: "session_plugin_place", session_id: TAKEN, plugin: PLUGIN, pack: "UEFDSw==" }],
  ["ほかのマシンのコンテナへのファイル", { name: "session_file_place", session_id: TAKEN, file: "numbers", text: "x" }],
  ["ほかのマシンのコンテナへのシークレット", { name: "session_secrets_place", session_id: TAKEN, generation: 1, selected: true }],
])("%sを選ぶ頼みを断り、何も変えない", async (_, params) => {
  const { changes, run } = setup();
  await expect(run(params)).rejects.toMatchObject({ code: -32602 });
  expect(changes()).toEqual([]);
});

describe("ファイルの配置", () => {
  const target = `id-${namesOf(OWN).container}`;

  it.each([
    [{ name: "session_file_place", ...session, file: "numbers", text: "[1]" }, "/opt/nd-session/session-numbers.json", "[1]"],
    [{ name: "session_file_place", ...session, file: "project", text: "{}" }, "/opt/nd-session/project.json", "{}"],
    [{ name: "session_file_place", ...session, file: "language", text: "{}" }, "/opt/nd-session/language.json", "{}"],
    [{ name: "session_file_place", ...session, file: "project_image", text: "{}" }, "/opt/nd-session/project-image.json", "{}"],
    [{ name: "session_file_place", ...session, file: "docker_problem", text: "{}" }, "/opt/nd-session/docker-problem.json", "{}"],
    [{ name: "session_bundle_place", ...session, bundle: "script" }, "/opt/nd-session/session.sh", "手順"],
    [{ name: "session_bundle_place", ...session, bundle: "clis_script" }, "/opt/nd-session/clis.sh", "clis"],
    [{ name: "session_bundle_place", ...session, bundle: "tmux_conf" }, "/etc/tmux.conf", "tmux"],
    [{ name: "session_bundle_place", ...session, bundle: "runtime" }, "/opt/nd-session/nd-runtime.mjs", "// 配布物"],
    [{ name: "session_bundle_place", ...session, bundle: "approval_mode" }, "/opt/nd-session/approvals/mode", "all\n"],
  ])("%j は、決まった場所に、標準入力で渡した中身を管理者で置く", async (params, path, text) => {
    const { calls, run } = setup();
    expect(await run(params)).toMatchObject({ code: 0 });
    const { args, input } = calls.at(-1)!;
    expect(args.slice(0, 7)).toEqual(["exec", "--interactive", "--user", "0", target, "sh", "-c"]);
    expect(args.slice(8)).toEqual(["sh", path, String(Buffer.byteLength(text))]);
    expect(input).toBe(text);
  });

  it("プラグインの置き場の手順は、コマンドを選べず、管理者で打つ", async () => {
    const { calls, run } = setup();
    const mark = JSON.stringify(["acme/skills", "demo", PLUGIN.commit_sha]);
    await run({ name: "session_plugins_keep", ...session, plugins: [PLUGIN] });
    expect(calls.at(-1)).toMatchObject({ args: ["exec", "--interactive", "--user", "0", target, "bash", "/opt/nd-session/session.sh", "plugins-keep"], input: JSON.stringify({ demo: mark }) });
    await run({ name: "session_plugin_place", ...session, plugin: PLUGIN, pack: "UEFDSw==" });
    expect(calls.at(-1)).toMatchObject({ args: ["exec", "--interactive", "--user", "0", target, "bash", "/opt/nd-session/session.sh", "plugin-place", "demo", "demo", PLUGIN.commit_sha, mark, String(20 * 1024 * 1024)], input: "UEFDSw==" });
    const listed = JSON.stringify({ name: "demo", skills: ["./a"] });
    await run({ name: "session_plugin_place", ...session, plugin: { ...PLUGIN, manifest: listed }, pack: "UEFDSw==" });
    expect(calls.at(-1)!.args.slice(7)).toEqual(["plugin-place-listed", "demo", "demo", PLUGIN.commit_sha, JSON.stringify(["acme/skills", "demo", PLUGIN.commit_sha, listed]), String(20 * 1024 * 1024), listed]);
  });

  it("空の文字列か、置かない頼みなら、前に置いたものを消す", async () => {
    const { changes, run } = setup();
    await run({ name: "session_file_place", ...session, file: "docker_problem", text: "" });
    await run({ name: "session_bundle_place", ...session, bundle: "no_managed_settings" });
    await run({ name: "session_documents_place", ...session, place: null });
    expect(changes().map((args) => args.slice(5))).toEqual([["rm", "-f", "/opt/nd-session/docker-problem.json"], ["rm", "-f", "/etc/claude-code/managed-settings.json"], ["rm", "-f", "/opt/nd-session/nd-doc.json", "/usr/local/bin/nd-doc"]]);
  });

  it("サイドカーの設定は、セッションの利用者で作業場所に置き、要るときだけ番号の範囲を写す", async () => {
    const { changes, run } = setup();
    await run({ name: "sidecar_settings_place", ...session, narrow_ids: false });
    expect(changes()).toHaveLength(1);
    expect(changes()[0]!.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "node", target]);
    await run({ name: "sidecar_settings_place", ...session, narrow_ids: true });
    expect(changes().slice(2).map((args) => [args[0], args[2]])).toEqual([["cp", `id-${namesOf(OWN).sidecar}:/etc/subuid`], ["cp", `id-${namesOf(OWN).sidecar}:/etc/subgid`]]);
  });
});

describe("シークレットと証明", () => {
  const VALUES = [
    { name: "session_secrets_place", ...received, selected: true },
    { name: "session_secrets_give", ...received, revision: 2 },
    { name: "session_cloud_tokens_place", ...received },
    { name: "session_cloud_tokens_remove", ...session },
    { name: "session_cloud_tokens_renew", ...session, tokens: "received" },
    { name: "session_cloud_tokens_renew", ...session, tokens: "none" },
    { name: "session_mission_token_prepare", ...session },
    { name: "session_mission_token_remove", ...session },
  ];
  it.each(VALUES.map((params) => [params.name, params] as const))("%s は、値を引数にも結果にも載せない。手順が値を出して失敗しても同じ", async (_, params) => {
    const leaky: CommandResult = { code: 1, stdout: VALUE, stderr: `${VALUE} ${TOKEN}` };
    for (const answer of [undefined, (args: readonly string[]) => (args.includes("/opt/nd-session/session.sh") && !args.includes("sh") ? leaky : undefined)]) {
      const { calls, run } = setup({}, answer);
      const result = JSON.stringify(await run(params));
      expect(result).toContain(answer === undefined || params.name === "session_cloud_tokens_place" ? '"problem":null' : '"problem":"not_placed"');
      expect(result).not.toContain(VALUE);
      expect(calls.flatMap(({ args }) => args).join("\n")).not.toContain(VALUE);
      if (params.name !== "session_secrets_place" && params.name !== "session_secrets_give") expect(result).not.toContain(TOKEN);
    }
  });

  it("選んだシークレットは、本体が受け取って標準入力で置き、選んでいなければ空の組で置き換える", async () => {
    const { calls, placed, run } = setup();
    expect(await run({ name: "session_secrets_place", ...received, selected: true })).toEqual({ problem: null, text: "" });
    expect(calls.at(-1)!.args.slice(2)).toEqual(["--user", "node", `id-${namesOf(OWN).container}`, "bash", "/opt/nd-session/session.sh", "secrets"]);
    expect(calls.at(-1)!.input).toContain(VALUE);
    await run({ name: "session_secrets_place", ...received, selected: false });
    expect(calls.at(-1)!.input).toBe("[]");
    expect(placed).toEqual([OWN, OWN]);
  });

  it("後から足した組は、要る CLI を入れてから置き、入れられなかった CLI と置いた版を返す", async () => {
    const { changes, run } = setup({}, (args) => (args.at(-1) === "aws" ? { code: 1, stdout: "", stderr: "" } : undefined));
    expect(await run({ name: "session_secrets_give", ...received, revision: 2 })).toEqual({ problem: null, text: "", revision: 3, missing_clis: ["aws"], cli_exit_code: 1 });
    expect(changes().map((args) => args.at(-1))).toEqual([String(Buffer.byteLength("clis")), "aws", "secrets"]);
  });
});

describe("イメージ", () => {
  const DOCKERFILE = "ARG ND_SESSION_IMAGE\nFROM ${ND_SESSION_IMAGE}\nRUN true\n";

  it("共通のイメージを nd-factory の名前で組み立て、出力を渡し、文脈を残さない", async () => {
    const { changes, run } = setup({}, (args, opts) => (args[0] === "build" ? (opts?.onOutput?.("#5 [3/6] RUN"), ok()) : undefined));
    const out: string[] = [];
    expect(await run({ name: "session_image_build", layer: "session", timeout_ms: 1_000 }, { onOutput: (text) => out.push(text) })).toMatchObject({ code: 0 });
    expect(changes()[0]!.slice(0, 3)).toEqual(["build", "--tag", COMMON]);
    expect(changes()[0]).not.toContain("--allow");
    expect(out).toEqual(["#5 [3/6] RUN"]);
    expect(await readdir(dir)).toEqual(["nd-runtime.mjs"]);
  });

  it("プロジェクトのイメージは、Dockerfile から決まる名前で 2 回に分けて組み立てる", async () => {
    const { calls, changes, run } = setup();
    const found = (await run({ name: "project_image_find", dockerfile: DOCKERFILE })) as { image: string; dockerfile: string };
    expect(found).toMatchObject({ image: expect.stringMatching(/^[0-9a-f]{12}$/), present: true });
    await run({ name: "project_image_build", image: found.image, dockerfile: DOCKERFILE, timeout_ms: 1_000 });
    expect(calls.at(-1)).toMatchObject({ args: expect.arrayContaining(["--tag", `nd-project:${found.image}-project`, "-"]), input: DOCKERFILE });
    await run({ name: "project_image_finish", image: found.image, timeout_ms: 1_000 });
    await run({ name: "project_image_remove", image: found.image, stage: true });
    expect(changes().slice(1).map((args) => args.slice(0, 3))).toEqual([["build", "--tag", `nd-project:${found.image}`], ["rmi", `nd-project:${found.image}-project`]]);
  });

  it("出力が止まった組み立ては、止まったと返す", async () => {
    const stalled = setup({}, (args) => {
      if (args[0] === "build") throw Object.assign(new Error("進まない"), { code: "EIDLE" });
      return undefined;
    });
    expect(await stalled.run({ name: "session_image_build", layer: "base", timeout_ms: 1_000 })).toEqual({ error: "stalled", text: "" });
  });

  it("置いてあるイメージは、今の中身と要約値の合うものだけを取る", async () => {
    const digest = `sha256:${"a".repeat(64)}`;
    const ref = `registry.example.com/nd/session@${digest}`;
    const at = (tag: string) => `registry.example.com/nd/session:${tag}@${digest}`;
    const answer = (listed: string) => (args: readonly string[]) => (args.includes("{{json .RepoDigests}}") ? ok(listed) : undefined);
    const current = COMMON.split(":")[1]!;
    const good = setup({ published: at(current) }, answer(JSON.stringify([ref])));
    expect(await good.run({ name: "session_image_pull" })).toEqual({ problem: null });
    expect(good.changes()).toEqual([["pull", ref], ["tag", ref, COMMON], ["rmi", ref]]);
    expect(await setup({ published: at(current) }, answer("[]")).run({ name: "session_image_pull" })).toEqual({ problem: "session_image_digest_mismatch" });
    expect(await setup({ published: at(DIGEST) }).run({ name: "session_image_pull" })).toEqual({ problem: "session_image_not_published" });
    expect(await setup().run({ name: "session_image_pull" })).toEqual({ problem: "none" });
  });
});

describe("読むだけの操作", () => {
  it("部品とボリュームの今の姿を返し、無ければ無いと、ほかの登録のものなら失敗を返す。どれも何も変えない", async () => {
    const { changes, run } = setup();
    expect(await run({ name: "session_part_find", ...session, part: "session" })).toMatchObject({ running: false, paused: false, image: "sha256:今のコンテナ", consult: true, mission: false });
    expect(await run({ name: "session_part_find", session_id: NEW, part: "session" })).toBeNull();
    expect(await run({ name: "session_volume_find", ...session, volume: "work" })).toBe(true);
    expect(await run({ name: "session_volume_find", session_id: NEW, volume: "work" })).toBe(false);
    expect(await run({ name: "session_part_find", session_id: TAKEN, part: "sidecar" })).toMatchObject({ error: "name_taken" });
    expect(await run({ name: "session_volume_find", session_id: TAKEN, volume: "work" })).toMatchObject({ error: "name_taken" });
    expect(changes()).toEqual([]);
  });

  it.each([
    ["29.0.0\n", 0, "ready"],
    ["25.0.0\n", 0, "docker_too_old"],
    ["", 1, "docker_unavailable"],
  ])("Docker の版 %j・終了コード %i を %s と読む", async (stdout, code, state) => {
    expect(await setup({}, ([first]) => (first === "version" ? { code, stdout, stderr: "" } : undefined)).run({ name: "docker_ready" })).toBe(state);
  });

  it("手元のイメージの ID と組み立てた時刻を返し、無ければ null を返す", async () => {
    const withImage = setup({}, (args) => (args[0] === "image" ? (args.at(-1) === COMMON ? ok("sha256:共通 2026-12-01T00:00:00Z\n") : { code: 1, stdout: "", stderr: "No such image" }) : undefined));
    expect(await withImage.run({ name: "image_find", image: "session" })).toEqual({ id: "sha256:共通", created_at: Date.parse("2026-12-01T00:00:00Z") });
    expect(await withImage.run({ name: "image_find", image: "sidecar" })).toBeNull();
  });
});

it("サイドカーのメモリの上限が、もう合っていれば変えない", async () => {
  const GIB = 1024 ** 3;
  const own = { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.session": OWN };
  const fit = async (memory: number) => {
    const { changes, run } = setup({}, (args) => (args[0] === "info" ? ok(`${32 * GIB}\n`) : args[0] === "container" && !args.includes("--format") ? ok(JSON.stringify([{ Config: { Labels: own }, HostConfig: { Memory: memory } }])) : undefined));
    expect(await run({ name: "sidecar_memory_fit", ...session })).toMatchObject({ code: 0 });
    return changes().map(([command]) => command);
  };
  expect(await fit(1)).toEqual(["update"]);
  expect(await fit(sidecarMemory(32 * GIB))).toEqual([]);
});

describe("コンテナの中の手順", () => {
  const container = `id-${namesOf(OWN).container}`;
  const script = ["bash", "/opt/nd-session/session.sh"];
  const THEME = "thm_01890a5d-ac96-774b-bcce-0000000000d1";
  const mission = `mission/${OWN}`;

  it.each([
    [{ kind: "clone", repository: "acme/web", branch: "dev", mission_branch: null }, [container, ...script, "clone", "acme/web", "dev"], undefined],
    [{ kind: "clone", repository: "acme/web", branch: mission, mission_branch: mission }, [container, ...script, "clone", "acme/web", "", mission], undefined],
    [{ kind: "start", repository: "acme/web", theme: null, mission_branch: null, context_extension: true }, ["--env", "ND_CONTEXT_EXTENSION=1", container, ...script, "start", OWN, "acme/web"], undefined],
    [{ kind: "start", repository: "acme/web", theme: { theme_id: THEME }, mission_branch: null, context_extension: false }, [container, ...script, "start", OWN, "acme/web", THEME], undefined],
    [{ kind: "start", repository: "acme/web", theme: { theme_id: THEME, folder: "themes/a" }, mission_branch: null, context_extension: false }, [container, ...script, "start", OWN, "acme/web", THEME, "themes/a"], undefined],
    [{ kind: "start", repository: "acme/web", theme: { theme_id: THEME }, mission_branch: mission, context_extension: false }, [container, ...script, "start", OWN, "acme/web", THEME, "", mission], undefined],
    [{ kind: "run", repository: "acme/web", issue: 12 }, [container, ...script, "run", "acme/web", "12"], undefined],
    [{ kind: "interrupt" }, [container, ...script, "interrupt"], undefined],
    [{ kind: "update_ndf" }, [container, ...script, "update-ndf"], undefined],
    [{ kind: "consult_notes", text: "{}" }, ["--interactive", container, ...script, "consult-notes"], "{}"],
    [{ kind: "handoff", repository: "acme/web", file: "a.md", text: "本文" }, ["--interactive", container, ...script, "handoff", "acme/web", "a.md"], "本文"],
    [{ kind: "docker_answers" }, [container, "docker", "version"], undefined],
  ])("%j を、確かめたコンテナの ID で打ち、本文は標準入力で渡す", async (value, args, input) => {
    const { calls, run } = setup();
    expect(await run(step(value))).toMatchObject({ code: 0 });
    expect(calls.at(-1)).toEqual({ args: ["exec", ...args], input });
  });

  it("止める支度は、強制なら区切りを待たない引数を足し、出力を出るたびに渡す", async () => {
    const seen: string[] = [];
    const { changes, run } = setup({}, (args, opts) => (args.includes("stop") ? (opts?.onOutput?.("step: push\n"), ok()) : undefined));
    await run(step({ kind: "stop", repository: "acme/web", force: false }), { onOutput: (text) => seen.push(text) });
    await run(step({ kind: "stop", repository: "acme/web", force: true }));
    expect(changes().map((args) => args.at(-1) === "force")).toEqual([false, true]);
    expect(seen).toEqual(["step: push\n"]);
  });

  it("通り道から頼まれた手順とサイドカーの出力は、渡した値を伏せて返す。値が分からなければ返さない。本体の中で直に行うときは、呼んだ側が伏せる", async () => {
    const leaky = setup({}, ([first]) => (first === "exec" || first === "logs" ? { code: 1, stdout: "", stderr: `token=${VALUE}` } : undefined));
    // 値を渡して、伏せる対象にする
    await leaky.run({ name: "session_secrets_place", ...received, selected: true });
    for (const params of [step({ kind: "update_ndf" }), { name: "sidecar_log_read", ...session }]) {
      expect(await leaky.run(params)).toEqual({ code: 1, stdout: "", stderr: "token=[redacted]" });
      expect(await leaky.run(params, { masksLater: true })).toMatchObject({ stderr: `token=${VALUE}` });
      expect(await leaky.run(params, { maskOf: async () => null })).toEqual({ error: "EMASK", text: "" });
    }
  });

  it("hook の写しを本体の持つ配布物に入れ替え、置いたものの SHA-256 を返す。置けなければ終了コードを返す", async () => {
    const { calls, run } = setup();
    expect(await run({ name: "session_hook_replace", ...session })).toEqual({ sha256: createHash("sha256").update("// 配布物").digest("hex") });
    expect(calls.at(-1)).toMatchObject({ args: ["exec", "--interactive", container, "sh", "-c", expect.stringContaining("hook-install"), "sh", expect.stringContaining("nd-runtime.mjs"), "12"], input: "// 配布物" });
    expect(await setup({}, ([first]) => (first === "exec" ? { code: 3, stdout: "", stderr: "" } : undefined)).run({ name: "session_hook_replace", ...session })).toEqual({ sha256: null, exit_code: 3 });
  });
});

describe("収集コンテナ", () => {
  const collector = (from: string) => setup({}, (args) => (args[0] === "container" && args.at(-1) === "nd-collector" ? ok(`true sha256:古い ${from}\n`) : undefined));

  it("ネットワークを持たず、受け渡しのボリュームだけを付けて作る", async () => {
    const { changes, run } = setup();
    expect(await run({ name: "collector_find" })).toBeNull();
    expect(await run({ name: "collector_create" })).toMatchObject({ code: 0 });
    const args = changes().at(-1)!;
    expect(args.join(" ")).toContain("run --detach --name nd-collector --restart no --network none --mount type=volume,src=nd-relay,");
    expect(args.filter((arg) => arg === "--mount")).toHaveLength(1);
  });

  it("利用者が別のイメージで作った同じ名前のコンテナは消さない", async () => {
    const own = collector("node:alpine");
    expect(await own.run({ name: "collector_find" })).toEqual({ running: true, image_id: "sha256:古い", own_image: true });
    await own.run({ name: "collector_remove" });
    expect(own.changes()).toEqual([["rm", "--force", "nd-collector"]]);
    const other = collector("acme/collector:1");
    await expect(other.run({ name: "collector_remove" })).rejects.toMatchObject({ code: -32602 });
    expect(other.changes()).toEqual([]);
  });

  it("通常のコンテナを動かせない間は、作らず、起こさない", async () => {
    const { changes, run } = setup({ containersAllowed: () => false });
    for (const name of ["collector_create", "collector_start"]) expect(await run({ name })).toEqual({ error: "storage_reserving", text: "" });
    expect(changes()).toEqual([]);
  });
});

it("取り決めの版は 14 で、版 13 のコンテナの部分も受ける", () => {
  expect(CHANNEL_PROTOCOL).toBe(14);
  expect([12, 13, 14, 15].map((protocol) => acceptsProtocol(protocol))).toEqual([false, true, true, false]);
});

describe("セッションの管理が操作を直に行う入口", () => {
  const hostOf = (operate: LocalOperate) => createSessionHost({ docker: () => Promise.reject(new Error("直に打たない")), machineId: MACHINE_ID, onProblem: () => undefined, operate });
  const stop = { name: "session_part_stop", session_id: OWN, part: "session" } as const;

  it("コマンドの結果を返し、本体が断った操作は、コマンドの失敗として返す", async () => {
    const { run } = setup();
    const host = hostOf(run);
    expect(await host.operate(stop)).toMatchObject({ code: 0 });
    expect(await host.operate({ ...stop, session_id: NEW })).toMatchObject({ code: 1 });
    await expect(host.mustOperate("stop_failed", { ...stop, session_id: NEW })).rejects.toMatchObject({ code: "stop_failed" });
  });

  it("終わらなかった操作は、`docker` を直に打ったときと同じ種類の失敗にする", async () => {
    const failing = (error: string) => hostOf(async () => ({ error, text: "理由" })).operate(stop);
    await expect(failing("name_taken")).rejects.toMatchObject({ code: "name_taken", text: "理由" });
    await expect(failing("stalled")).rejects.toBeInstanceOf(Stalled);
    await expect(failing("ENOENT")).rejects.toMatchObject({ code: "docker_unavailable" });
    expect(await failing("ETIMEDOUT")).toMatchObject({ code: 124 });
    await expect(failing("failed")).rejects.not.toBeInstanceOf(SessionFailure);
  });
});
