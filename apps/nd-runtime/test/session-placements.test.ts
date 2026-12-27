import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { sessionNames, type SessionManager, type SessionManagerDeps } from "../src/session-containers.ts";
import { createOperatingManager, createOwned } from "./fixtures/session-manager.ts";
import { MACHINE_ID } from "./support.ts";

// セッションの組み立てから呼んだときの、コンテナの中のファイル・CLI・シークレット・証明の配置（#2935）。操作そのものの守りは session-operations.test.ts が見る

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as const;
const { container } = sessionNames(SES, MACHINE_ID);
const SECRET = "作り物のシークレットの値";
const TOKEN = "作り物のミッションの証明";
const secrets = [{ name: "AWS_CONFIG_FILE", value: SECRET, file: true }] as never;
const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const RUNNING = [{ session_id: SES, state: "running" as const }];
const mission: SessionInstruction = { session_id: SES, generation: 1, kind: "start", repository: "acme/notes", branch: `mission/${SES}`, confirmed: null, team_id: TEAM, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true } };
const withValues: SessionInstruction = { ...mission, secrets: true, cloud_tokens: true };
const EVIDENCE = { version: 1, request_id: "d".repeat(64), kind: "release", repository: "acme/web", issue: 12, pull_request: null, head: null, answer: "approved", answered_at: "2026-12-25T00:00:00.000Z" } as const;

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-session-placements-"));
  await writeFile(join(root, "nd-runtime.mjs"), "// runtime");
});
afterEach(async () => await rm(root, { recursive: true, force: true }));

/** 動いているコンテナへの配置の決めた操作の名前 */
const PLACEMENTS = /^session_(?:(?:file|bundle|documents|secrets|cloud_tokens)_place|secrets_give|clis_update|cloud_tokens_remove|mission_token_(?:prepare|remove))$/;
type Call = { readonly args: readonly string[]; readonly input: string | undefined };

/** `machine` は、偽の Docker がコンテナのラベルとして答えるマシン。`refused` なら、動いているコンテナへの配置の決めた操作をすべて断る */
function setup({ machine = MACHINE_ID, refused = false, answer = () => undefined, ...over }: { machine?: string; refused?: boolean; answer?: (args: readonly string[], opts: Parameters<CommandRunner>[1]) => Promise<CommandResult> | undefined } & Partial<SessionManagerDeps> = {}) {
  const owned = createOwned();
  const calls: Call[] = [];
  const problems: string[] = [];
  const operations: { readonly name: string; readonly text: string }[] = [];
  const docker: CommandRunner = async (args, opts) => {
    calls.push({ args, input: opts?.input });
    if (args[0] === "version") return ok("29.4.3\n");
    // 決めた操作が、打つ相手を確かめて ID を読む。セッションのコンテナは、始める手順を通さずに配置だけを見るときもあるものとする
    if (args.at(-1) === container && args.some((arg) => arg.includes("{{.Id}}"))) return ok(`id-${container} ${machine} session\n`);
    return (await answer(args, opts)) ?? owned.answer(args) ?? ok();
  };
  const deps: Parameters<typeof createOperatingManager>[0] = {
    dir: root, machineId: MACHINE_ID, docker, collectorName: "nd-relay-collector", bundlePath: join(root, "nd-runtime.mjs"), wait: async () => undefined,
    receiveSecrets: async () => secrets, receiveGivenSecrets: async () => ({ secrets, revision: 3 }), receiveCloudTokens: async () => true, receiveHandoff: async () => null, forgetCloudTokens: () => undefined,
    deliverSettings: async () => undefined, onOutOfMemory: () => undefined, onReport: () => undefined, onProblem: (reason) => void problems.push(reason), missionApi: () => "https://nd.example.com",
    refuses: ({ name }) => refused && PLACEMENTS.test(name),
    ...over,
  };
  const manager: SessionManager = createOperatingManager(deps, (operation, result) => void operations.push({ name: operation.name, text: JSON.stringify({ operation, result }) }));
  /** 動いているセッションのコンテナへ、管理者で打ったもの */
  const asRoot = () => calls.filter(({ args }) => args[0] === "exec" && args[args.indexOf("--user") + 1] === "0");
  return { asRoot, calls, manager, operations, problems };
}
const start = async (m: SessionManager, i = mission) => {
  m.accept([i], [TEAM]);
  await m.idle();
  return m.reports();
};

describe("管理者での配置", () => {
  it("始めるときに管理者で打つのは、確かめたコンテナの ID への、置き場の決まった配置と CLI の更新だけである", async () => {
    const { asRoot, manager } = setup();
    expect(await start(manager)).toMatchObject([{ kind: "running" }]);
    const PLACES = ["/etc/tmux.conf", "/etc/claude-code/managed-settings.json", "/opt/nd-session/nd-runtime.mjs", "/opt/nd-session/clis.sh", "/opt/nd-session/session.sh", "/opt/nd-session/language.json", "/opt/nd-session/approvals/mode", "/opt/nd-session/onboarding.json", "/opt/nd-session/docker-problem.json", "/opt/nd-session/project-image.json"];
    const places = asRoot().map(({ args }) => args.find((arg) => PLACES.includes(arg)));
    expect(places).not.toContain(undefined);
    expect(new Set(places)).toEqual(new Set(PLACES));
    for (const { args } of asRoot()) expect(args.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", `id-${container}`]);
  });

  it("決めた操作を断られたら、直に管理者で打って置くことはせず、ミッションのセッションを始めない", async () => {
    const { asRoot, manager, problems } = setup({ refused: true });
    expect(await start(manager)).toMatchObject([{ kind: "failed", problem: { code: "container_failed" } }]);
    manager.placeSessionNumbers([{ session_id: SES, numbers: { short_id: 12, sessions: [] } as never }], RUNNING);
    await vi.waitFor(() => expect(problems).toEqual(expect.arrayContaining(["session_tmux_conf_not_refreshed", "session_hook_not_refreshed", "session_cli_not_updated", "session_ndf_not_updated", "session_numbers_not_placed"])));
    expect(asRoot()).toEqual([]);
  });

  it("ほかのマシンのコンテナには、一覧も承認の証拠も置かない", async () => {
    const { asRoot, manager, problems } = setup({ machine: "mch_other" });
    manager.placeSessionNumbers([{ session_id: SES, numbers: { short_id: 12, sessions: [] } as never }], RUNNING);
    manager.placeDocuments([{ session_id: SES, place: { web_origin: "https://nd.example.com", team_id: TEAM, project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo: null } }], RUNNING);
    expect(await manager.placeApprovalEvidence(SES, EVIDENCE)).toBe(false);
    await vi.waitFor(() => expect(problems.toSorted()).toEqual(["session_documents_not_placed", "session_numbers_not_placed"]));
    expect(asRoot()).toEqual([]);
  });

  it("止める合図で、打っている途中の CLI の更新をすぐ終える", async () => {
    const stopping = new AbortController();
    let updating: AbortSignal | undefined;
    const { manager } = setup({
      signal: stopping.signal,
      // 決めた操作の側の合図は、まだ来ていない（runtime-container.ts は、後から閉じる）
      answer: (args, opts) => {
        if (!args.includes("bash") || args.at(-1) !== "/opt/nd-session/clis.sh") return undefined;
        updating = opts?.signal;
        return new Promise((_, reject) => opts?.signal?.addEventListener("abort", () => reject(new Error("止めた")), { once: true }));
      },
    });
    manager.accept([mission], [TEAM]);
    await vi.waitFor(() => expect(updating).toBeDefined());
    stopping.abort();
    await manager.idle();
    expect(updating).toBe(stopping.signal);
  });
});

describe("シークレットと証明の配置", () => {
  it("値は本体が標準入力で置き、決めた操作の引数と結果にも、docker の引数にも載せない", async () => {
    const { calls, manager, operations } = setup();
    await start(manager, withValues);
    manager.giveSecrets([{ session_id: SES, generation: 1, revision: 2 }], RUNNING);
    await manager.idle();
    expect(await manager.placeMissionToken(SES, TOKEN)).toBe(true);
    expect(calls.filter(({ input }) => input?.includes(SECRET))).toHaveLength(2);
    expect(calls.filter(({ input }) => input?.includes(TOKEN))).toHaveLength(1);
    expect(await manager.placeMissionToken(SES, null)).toBe(true);
    expect(operations.map(({ name }) => name)).toEqual(expect.arrayContaining(["session_secrets_place", "session_cloud_tokens_place", "session_secrets_give", "session_mission_token_prepare", "session_mission_token_remove"]));
    const visible = [...operations.map(({ text }) => text), ...calls.flatMap(({ args }) => args)].join("\n");
    expect(visible).not.toContain(SECRET);
    expect(visible).not.toContain(TOKEN);
  });
});
