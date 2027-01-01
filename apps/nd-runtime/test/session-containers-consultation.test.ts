import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import missionScenarioFiles from "@nd-factory/contracts/generated/mission-scenario-files.json" with { type: "json" };
import type { SessionInstruction, SessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { diffOf } from "../src/consultation-diffs.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import { createStridedHarness } from "./fixtures/strided-harness.ts";
import { MACHINE_ID } from "./support.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, sessionCreates, TEAM } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

let h: Harness | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
});

describe("ndf-home のリポジトリの相談（#818・#2420）", () => {
  const COMMIT = "a".repeat(40);
  const consulting = (over: Partial<SessionInstruction> = {}): SessionInstruction => instruction({ repository: "acme/notes", consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false }, ...over });
  const mountsOf = (call: readonly string[]): string[] => call.flatMap((arg, i) => (arg === "--mount" ? [String(call[i + 1])] : []));
  /** 一時のコンテナで打った session.sh の手順と、そのマウント */
  const oneOffs = (docker: FakeDocker) => docker.calls.flatMap((c) => (c[0] === "run" && c.includes("--rm") ? [{ step: String(c[c.indexOf("/opt/nd-session/session.sh") + 1]), mounts: mountsOf(c), offline: c.includes("none") }] : []));
  const LOGIN = /volume-subpath=gh|,dst=\/auth$/;

  it("相談のコンテナにも開発のセッションと同じログイン（Claude・GitHub・Codex・Kiro）を渡し、サイドカーもキューの続きも起動しない", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    expect(await process(manager(docker), consulting())).toEqual([{ ...DONE, kind: "running" }]);
    const made = docker.containers.get(NAMES.container)?.args ?? [];
    expect(mountsOf(made).flatMap((m) => /volume-subpath=(.+)$/.exec(m)?.[1] ?? [])).toEqual(["claude-accounts", "claude-shared", "gh", "codex", "kiro", SES]);
    const other = fakeDocker();
    await process(manager(other), instruction());
    expect(mountsOf(made)).toEqual(mountsOf(other.containers.get(NAMES.container)?.args ?? []));
    expect(made).not.toContain("NDF_ASK_SCREEN=1");
    expect(made).not.toContain("--tmpfs");
    expect([...docker.containers.keys()]).toEqual(["nd-relay-collector", NAMES.container]);
    const inside = docker.calls.filter((c) => c[0] === "exec").map((c) => c.join(" "));
    // 取得も、開発のセッションと同じに、コンテナの中で本人のログインで行う
    expect(inside.findIndex((c) => c.endsWith("session.sh clone acme/notes "))).toBeGreaterThan(-1);
  });

  describe("MCP・コネクタ・claude.ai の道具を断たない（#2416）", () => {
    const MANAGED = "/etc/claude-code/managed-settings.json";
    const mission = (over: Partial<SessionInstruction> = {}): SessionInstruction => consulting({ branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true }, ...over });
    const claudeAt = (calls: readonly string[][]) => calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start"));
    const REMOVES = ["exec", "--interactive", "--user", "0", NAMES.container, "rm", "-f", MANAGED];

    it("ミッションのセッションに管理の設定を置かず、前の版が置いたものを、再開のときも Claude Code の起動の前に root で消す", async () => {
      const docker = fakeDocker();
      const m = manager(docker);
      expect(await process(m, mission())).toEqual([{ ...DONE, kind: "running" }]);
      expect(await process(m, mission({ kind: "stop", generation: 2 }))).toMatchObject([{ kind: "stopped" }]);
      const before = docker.calls.length;
      expect(await process(m, mission({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
      const resumed = docker.calls.slice(before);
      const removed = resumed.findIndex((c) => c.join(" ") === REMOVES.join(" "));
      expect(removed).toBeGreaterThan(-1);
      expect(claudeAt(resumed)).toBeGreaterThan(removed);
      // 管理の設定に触れるのは、始めるときと再開するときに消す所だけ
      expect(docker.calls.filter((c) => c.join(" ").includes("/etc/claude-code"))).toEqual([REMOVES, REMOVES]);
    });

    it("消せなければ記録に残し、会話は始める", async () => {
      const docker = fakeDocker();
      const problems: string[] = [];
      const runner: CommandRunner = async (args, opts) => (args.includes(MANAGED) ? bad(1, "") : await docker.runner(args, opts));
      expect((await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), mission()))[0]?.kind).toBe("running");
      expect(problems).toContain("managed_settings_not_removed");
    });
  });

  it("前の API が残した push の指示は、GitHub に触れずに断り、会話は続ける", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, consulting());
    const before = docker.calls.length;
    expect(await process(m, consulting({ kind: "push", generation: 2, commit: COMMIT }))).toMatchObject([{ generation: 2, kind: "failed", step: "push", problem: { code: "push_failed" } }]);
    expect(docker.calls.slice(before).filter((c) => c.includes("/opt/nd-session/session.sh"))).toEqual([]);
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
  });

  describe("材料を足す（#820）", () => {
    const PRJ = "prj_01890a5d-ac96-774b-bcce-000000000001";
    const material = { project_id: PRJ, name: "acme-web", repositories: [{ github_repo: "acme/web", primary: true, branch: null, doc_paths: ["docs"] }, { github_repo: "acme/api", primary: false, branch: "notes", doc_paths: ["docs", "spec"] }], progress: { items: [], runs: [] } };

    it("選んだプロジェクトのリポジトリを GitHub のログインのある側で読み、作業場所の外へ置き換えてから、案内を書いて起動する", async () => {
      const docker = fakeDocker();
      const m = manager(docker, { now: () => Date.parse("2026-12-19T03:04:05.000Z") });
      expect(await process(m, consulting({ materials: [material] }))).toEqual([{ ...DONE, kind: "running" }]);
      const steps = oneOffs(docker);
      expect(steps.map((s) => s.step)).toEqual(["init", "access", "consult-material", "consult-material", "consult-materials"]);
      const work = (mounts: readonly string[]) => mounts.some((mount) => mount.includes(`src=${NAMES.work},`));
      for (const { step, mounts, offline } of steps.filter((s) => s.step.startsWith("consult-material"))) {
        expect([step, mounts.some((mount) => LOGIN.test(mount)) && work(mounts)]).toEqual([step, false]);
        if (work(mounts)) expect([step, offline]).toEqual([step, true]);
      }
      const reads = docker.calls.filter((c) => c.includes("consult-material"));
      expect(reads.map((c) => c.slice(c.indexOf("consult-material") + 1))).toEqual([
        [PRJ, "acme/web", "yes", "", "2026-11-19", "docs"],
        [PRJ, "acme/api", "no", "notes", "2026-11-19", "docs", "spec"],
      ]);
      expect(docker.calls.find((c) => c.includes("consult-materials"))?.slice(-1)).toEqual([PRJ]);
      const noted = docker.inputs.find((c) => c.args.includes("consult-notes"));
      expect(JSON.parse(noted?.input ?? "null")).toEqual({ read_at: "2026-12-19T03:04:05.000Z", projects: [{ project_id: PRJ, name: "acme-web", repositories: ["acme/web", "acme/api"], repositories_rest: 0, progress: { items: [], runs: [] }, unread: [] }] });
      // 案内は起動の前に書く
      expect(docker.calls.findIndex((c) => c.includes("consult-notes"))).toBeLessThan(docker.calls.findIndex((c) => c.includes("start") && c.includes("thm_01890a5d-ac96-774b-bcce-0000000000c1")));
    });

    it("読めなかったリポジトリがあっても始め、案内と記録に残す", async () => {
      const docker = fakeDocker();
      const problems: string[] = [];
      docker.scripts["consult-material"] = bad(1, "gh が失敗しました");
      const m = manager(docker, { onProblem: (code: string) => problems.push(code) });
      expect(await process(m, consulting({ materials: [material] }))).toEqual([{ ...DONE, kind: "running" }]);
      expect(JSON.parse(docker.inputs.find((c) => c.args.includes("consult-notes"))?.input ?? "null").projects[0].unread).toEqual(["acme/web", "acme/api"]);
      expect(problems).toContain("consultation_material_not_read");
    });

    it("前の写しを消せなければ、見えなくなったプロジェクトの写しを読ませないよう始めない", async () => {
      const docker = fakeDocker();
      docker.scripts["consult-materials"] = bad(1, "材料の写しを置き換えられません");
      expect(await process(manager(docker), consulting())).toMatchObject([{ kind: "failed", problem: { code: "clone_failed" } }]);
    });

    it("材料を選ばなければ、何も読まずに前の写しだけを消し、案内を書かない", async () => {
      const docker = fakeDocker();
      await process(manager(docker), consulting());
      expect(docker.calls.filter((c) => c.includes("consult-material"))).toEqual([]);
      expect(docker.calls.find((c) => c.includes("consult-materials"))?.at(-1)).toBe("consult-materials");
      expect(docker.inputs.filter((c) => c.args.includes("consult-notes"))).toEqual([]);
    });
  });

  // 既存のプロジェクトへ伝える（#821）
  const HANDOVER = { repository: "acme/web", private: true, texts: { issues: [{ title: "請求の問い合わせ", body: "返事の下書きを AI が作る。" }], mvv: null } };

  it("渡す文は標準入力だけで渡し、GitHub のログインのある一時のコンテナに相談の作業場所を渡さない（#821）", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, consulting());
    docker.scripts["consult-issue"] = ok("issue: https://github.com/acme/web/issues/41\n");
    expect(await process(m, consulting({ kind: "hand", generation: 2, handover: HANDOVER }))).toEqual([{ ...DONE, generation: 2, kind: "handed", urls: ["https://github.com/acme/web/issues/41"], problem: null }]);
    const call = docker.calls.find((c) => c.includes("consult-issue")) ?? [];
    expect(call.slice(-3)).toEqual(["consult-issue", "acme/web", "private"]);
    expect(call.join(" ")).not.toContain("返事の下書き");
    expect(mountsOf(call).some((mount) => mount.includes(`src=${NAMES.work},`))).toBe(false);
    expect(mountsOf(call).some((mount) => LOGIN.test(mount))).toBe(true);
    expect(docker.inputs.find((i) => i.args.includes("consult-issue"))?.input).toBe(JSON.stringify(HANDOVER.texts));
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
  });

  it.each([
    [21, "visibility_changed"],
    [22, "hand_unknown"],
    [1, "hand_failed"],
  ])("consult-issue が %i で終わると、作ったものと理由を知らせる（#821）", async (code, problem) => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, consulting());
    docker.scripts["consult-issue"] = { code, stdout: "issue: https://github.com/acme/web/issues/41\n", stderr: "理由" };
    expect(await process(m, consulting({ kind: "hand", generation: 2, handover: HANDOVER }))).toEqual([{ ...DONE, generation: 2, kind: "handed", urls: ["https://github.com/acme/web/issues/41"], problem: { code: problem, text: "理由" } }]);
  });

  it("ミッションのセッションは、既定のブランチを直に取得し、セッションのブランチを起こして始める（#2420）", async () => {
    const docker = fakeDocker();
    const BRANCH = `mission/${SES}`;
    const mission = consulting({ branch: BRANCH, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true } });
    expect(await process(manager(docker), mission)).toEqual([{ ...DONE, kind: "running" }]);
    const inside = docker.calls.filter((c) => c[0] === "exec").map((c) => c.join(" "));
    const cloned = inside.findIndex((c) => c.endsWith(`session.sh clone acme/notes  ${BRANCH}`));
    expect(cloned).toBeGreaterThan(-1);
    expect(inside.findIndex((c) => c.endsWith(`start ${SES} acme/notes thm_01890a5d-ac96-774b-bcce-0000000000c2  ${BRANCH}`))).toBeGreaterThan(cloned);
  });

  describe("開発のセッションと同じ始め方（#2422）", () => {
    const mission = (over: Partial<SessionInstruction> = {}): SessionInstruction => consulting({ branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true }, ...over });

    it("ミッションのセッションは、ndf-home が Docker を使わなくてもサイドカーを付けて起こしてから会話を始め、質問と承認をフロントで受ける印を持つ", async () => {
      const docker = fakeDocker();
      docker.scripts["clone"] = ok("docker: no\nndf: no\nlogin: acme-dev\n");
      expect(await process(manager(docker), mission())).toEqual([{ ...DONE, kind: "running", repository: { ndf: false, branches: [], github_login: "acme-dev" } }]);
      expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
      expect(docker.containers.get(NAMES.container)?.args).toContain("NDF_ASK_SCREEN=1");
      const usable = docker.calls.findIndex((c) => c.join(" ") === `exec ${NAMES.container} docker version`);
      expect(usable).toBeGreaterThan(-1);
      expect(docker.calls.findIndex((c) => c.includes("start") && c.includes(SES))).toBeGreaterThan(usable);
    });

    it("前の版が作った、印の無いミッションのコンテナは、作業場所を残したまま再開で作り直す。新しい形のものは作り直さない", async () => {
      const docker = fakeDocker();
      const m = manager(docker);
      await process(m, mission());
      const made = docker.containers.get(NAMES.container) as { args: string[] };
      made.args = made.args.filter((arg) => arg !== "NDF_ASK_SCREEN=1");
      await process(m, mission({ kind: "stop", generation: 2 }));
      docker.calls.length = 0;
      expect(await process(m, mission({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
      expect(sessionCreates(docker)).toHaveLength(1);
      expect(docker.containers.get(NAMES.container)?.args).toContain("NDF_ASK_SCREEN=1");
      expect(docker.calls.filter((c) => c[0] === "volume" && c[1] === "rm" && c.includes(NAMES.work))).toEqual([]);
      await process(m, mission({ kind: "stop", generation: 4 }));
      docker.calls.length = 0;
      await process(m, mission({ generation: 5 }));
      expect(sessionCreates(docker)).toEqual([]);
    });
  });

  const MISSION: Partial<SessionInstruction> = { branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true } };
  it("アカウントのシークレットを Claude の前に置き、動いている間に届く組も受け取れると知らせる。値は引数に載せない（#2413）", async () => {
    const VALUE = "acme-account-value-1";
    const many: SessionSecrets = Array.from({ length: 65 }, (_, k) => ({ name: `ACME_KEY_${k}`, kind: "env", value: `${VALUE}-${k}` }));
    const placed = () => docker.inputs.filter((c) => c.args.at(-1) === "secrets").map((c) => JSON.parse(c.input) as unknown);
    const docker = fakeDocker();
    docker.loader = true;
    const m = manager(docker, { receiveSecrets: async () => many, receiveGivenSecrets: async () => ({ secrets: many.slice(1), revision: 1 }) });
    expect(await process(m, consulting({ ...MISSION, secrets: true }))).toEqual([{ ...DONE, kind: "running", live_secrets: true }]);
    expect(placed()).toEqual([many]);
    expect(sessionCreates(docker)[0]).toEqual(expect.arrayContaining(["--tmpfs"]));
    const order = docker.calls.map((c) => (c.at(-1) === "secrets" ? "secrets" : c.includes("start") && c.includes(SES) ? "claude" : "")).filter((name) => name !== "");
    expect(order).toEqual(["secrets", "claude"]);
    m.giveSecrets([{ session_id: SES, generation: 1, revision: 1 }], [{ session_id: SES, state: "running" }]);
    await vi.waitFor(() => expect(m.reports()).toContainEqual({ ...DONE, kind: "secrets_placed", revision: 1 }));
    expect(placed()).toEqual([many, many.slice(1)]);
    expect(docker.calls.flat().join(" ")).not.toContain(VALUE);
  });

  it("渡すと言われないミッションのセッションには、置き場を付けず、値も受け取らない（前の版の API。#2413）", async () => {
    const docker = fakeDocker();
    docker.loader = true;
    const receiveSecrets = vi.fn(async () => []);
    expect(await process(manager(docker, { receiveSecrets }), consulting(MISSION))).toEqual([{ ...DONE, kind: "running" }]);
    expect(receiveSecrets).not.toHaveBeenCalled();
    expect(sessionCreates(docker)[0]).not.toContain("--tmpfs");
  });

  describe("ミッションの証明の置き場（#2506）", () => {
    const API = "https://api.example.com";
    const given = (docker: FakeDocker) => docker.inputs.filter((c) => c.args.includes("mission-token")).map((c) => [c.args.at(-1), c.input === "" ? null : (JSON.parse(c.input) as unknown)]);

    it("ミッションのセッションにだけ、呼び方を Claude の前に置く。始めるときと止めるときは、先に頼むのをやめる", async () => {
      const docker = fakeDocker();
      const holdMissionToken = vi.fn(async () => undefined);
      const m = manager(docker, { missionApi: () => API, holdMissionToken });
      expect(await process(m, consulting({ ...MISSION, secrets: true }))).toMatchObject([{ kind: "running" }]);
      expect(given(docker)).toEqual([["write", { api: API, token: "" }]]);
      const at = (step: string) => docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes(step));
      expect(at("mission-token")).toBeLessThan(at("start"));
      expect(holdMissionToken.mock.calls).toEqual([[SES]]);
      await process(m, consulting({ ...MISSION, kind: "stop", generation: 2 }));
      expect(holdMissionToken.mock.calls).toEqual([[SES], [SES]]);

      const other = fakeDocker();
      await process(manager(other, { missionApi: () => API }), consulting());
      expect(given(other)).toEqual([]);
    });

    it("トグルを切っていれば何も置かず、置けなくても始めて記録に残す", async () => {
      const off = fakeDocker();
      await process(manager(off, { missionApi: () => null }), consulting({ ...MISSION, secrets: true }));
      expect(given(off)).toEqual([]);

      const failing = fakeDocker();
      failing.scripts["mission-token"] = bad(1, "書けません");
      const problems: string[] = [];
      expect(await process(manager(failing, { missionApi: () => API, onProblem: (reason: string) => problems.push(reason) }), consulting({ ...MISSION, secrets: true }))).toMatchObject([{ kind: "running" }]);
      expect(problems).toContain("mission_token_not_placed");
    });

    it("証明は標準入力だけで渡し、置き場ごと消せる", async () => {
      const docker = fakeDocker();
      const m = manager(docker, { missionApi: () => API });
      expect([await m.placeMissionToken(SES, "acme-mission-token"), await m.placeMissionToken(SES, null)]).toEqual([true, true]);
      expect(given(docker)).toEqual([["write", { api: API, token: "acme-mission-token" }], ["remove", null]]);
      expect(docker.calls.flat().join(" ")).not.toContain("acme-mission-token");
    });

    it("証明を頼む相手は、このマシンで動いているミッションのセッションだけ。Docker を使えなければ空", async () => {
      const docker = fakeDocker();
      const seen: string[][] = [];
      const listing = (result: CommandResult): CommandRunner => async (args, opts) => (args[0] === "ps" ? (seen.push([...args]), result) : await docker.runner(args, opts));
      expect(await manager({ ...docker, runner: listing(ok(`${SES} mission/${SES}\n${SES2} notes\n`)) }).missions()).toEqual([SES]);
      for (const label of ["label=dev.nd-factory.consult-repo", "status=running"]) expect(seen[0]).toContain(label);
      expect(await manager({ ...docker, runner: listing(bad(1, "Docker に届きません")) }).missions()).toEqual([]);
    });
  });

  it("リポジトリを取得できなければ、会話を起こさずに理由を知らせる", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = bad(12, "git clone が失敗しました");
    expect(await process(manager(docker), consulting())).toMatchObject([{ kind: "failed", step: "repository", problem: { code: "clone_failed" } }]);
    expect(docker.calls.some((c) => c.includes("start") && c.includes("acme/notes"))).toBe(false);
  });

  it("ミッションのセッションにだけ、シナリオの定義を Claude Code の起動の前に root で読むだけで置き、ほかの相談には置かない（#1813）", async () => {
    const FILE = "/opt/nd-session/onboarding.json";
    const claudeAt = (docker: FakeDocker) => docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start"));
    const docker = fakeDocker();
    const mission = consulting({ branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true } });
    expect((await process(manager(docker), mission))[0]?.kind).toBe("running");
    const at = docker.calls.findIndex((c) => c.includes(FILE));
    expect(docker.calls[at]?.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
    expect(docker.calls[at]?.join(" ")).toContain("644");
    const placed = JSON.parse(docker.inputs.find((c) => c.args.includes(FILE))?.input ?? "") as { scenarios: { id: string }[] };
    expect(placed.scenarios.map((s) => s.id)).toEqual(["browser-game", "phone-game", "free"]);
    expect(at).toBeLessThan(claudeAt(docker));

    const other = fakeDocker();
    expect((await process(manager(other), consulting()))[0]?.kind).toBe("running");
    expect(other.calls.filter((c) => c.includes(FILE))).toEqual([]);
  });

  describe("承認の証拠の置き場（#2418）", () => {
    const APPROVALS = "/opt/nd-session/approvals";
    const EVIDENCE = { version: 1, request_id: "d".repeat(64), kind: "release", repository: "acme/notes", issue: 12, pull_request: null, head: null, answer: "approved", answered_at: "2026-12-25T00:00:00.000Z" } as const;

    it("ミッションのセッションには、照合を求める印を Claude Code の起動の前に root で置き、証拠も root で置く", async () => {
      const docker = fakeDocker();
      const m = manager(docker);
      expect((await process(m, consulting(MISSION)))[0]?.kind).toBe("running");
      const at = docker.calls.findIndex((c) => c.includes(`${APPROVALS}/mode`));
      expect(docker.calls[at]?.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
      expect(at).toBeLessThan(docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start")));
      expect(docker.inputs.find((c) => c.args.includes(`${APPROVALS}/mode`))?.input).toBe("all\n");

      expect(await m.takesApprovalEvidence(SES)).toBe(true);
      expect(await m.placeApprovalEvidence(SES, EVIDENCE)).toBe(true);
      const placed = docker.inputs.find((c) => c.args.includes(`${APPROVALS}/${EVIDENCE.request_id}.json`));
      expect(placed?.args.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
      expect(JSON.parse(placed?.input ?? "")).toEqual(EVIDENCE);
    });

    it.each([
      ["開発のセッション", instruction()],
      ["ミッションでない相談", consulting()],
    ])("置き場も印も置かず、証拠も求めない: %s", async (_name, given) => {
      const docker = fakeDocker();
      const m = manager(docker);
      expect((await process(m, given))[0]?.kind).toBe("running");
      expect(docker.calls.flat().filter((arg) => arg.includes(APPROVALS))).toEqual([]);
      expect(await m.takesApprovalEvidence(SES)).toBe(false);
    });

    it("印を置けなければ、Claude Code を起動しない", async () => {
      const docker = fakeDocker();
      const runner: CommandRunner = async (args, opts) => (args.includes(`${APPROVALS}/mode`) ? bad(1, "") : await docker.runner(args, opts));
      expect(await process(manager(docker, { docker: runner }), consulting(MISSION))).toMatchObject([{ kind: "failed", problem: { code: "container_failed" } }]);
      expect(docker.calls.some((c) => c.includes("start") && c.includes("acme/notes"))).toBe(false);
    });

    it("証拠を書けなければ、書けなかったと返す", async () => {
      const docker = fakeDocker();
      const runner: CommandRunner = async (args, opts) => (args.includes(`${APPROVALS}/${EVIDENCE.request_id}.json`) ? bad(1, "") : await docker.runner(args, opts));
      expect(await manager(docker, { docker: runner }).placeApprovalEvidence(SES, EVIDENCE)).toBe(false);
    });
  });

  it("シナリオの定義を置けなければ記録に残し、ミッションのセッションは始める", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args.includes("/opt/nd-session/onboarding.json") ? bad(1, "") : await docker.runner(args, opts));
    const m = manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) });
    const mission = consulting({ branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true } });
    expect((await process(m, mission))[0]?.kind).toBe("running");
    expect(problems).toContain("onboarding_not_placed");
  });

  describe("ミッションシナリオ（#2199）", () => {
    const mission = consulting({ branch: `mission/${SES}`, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c2", web: false, mission: true } });
    /** `mission-scenarios` の手順に渡した中身（{パス: 中身}） */
    const placedIn = (docker: FakeDocker) => docker.inputs.flatMap((c) => (c.args.at(-1) === "mission-scenarios" ? [JSON.parse(c.input) as Record<string, string>] : []));

    const isDevelopment = (path: string): boolean => path.startsWith("skills/start-development/");
    const withoutDevelopment = Object.fromEntries(Object.entries(missionScenarioFiles).filter(([path]) => !isDevelopment(path)));

    it("トグルが On のミッションのセッションには、手順書を Claude Code の起動の前に root で置く", async () => {
      const docker = fakeDocker();
      expect((await process(manager(docker, { usesMissionScenarios: () => true }), mission))[0]?.kind).toBe("running");
      expect(placedIn(docker)).toEqual([withoutDevelopment]);
      const at = docker.calls.findIndex((c) => c.at(-1) === "mission-scenarios");
      expect(docker.calls[at]?.slice(0, 5)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container]);
      expect(at).toBeLessThan(docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start")));
    });

    it("トグルが Off なら置かずに、前に置いたものを消す", async () => {
      const docker = fakeDocker();
      expect((await process(manager(docker, { usesMissionScenarios: () => false }), mission))[0]?.kind).toBe("running");
      expect(placedIn(docker)).toEqual([{}]);
    });

    it.each([
      ["プロジェクトのセッション", instruction()],
      ["ミッションでない相談", consulting()],
    ])("トグルが On でも、何もしない: %s", async (_name, given) => {
      const docker = fakeDocker();
      expect((await process(manager(docker, { usesMissionScenarios: () => true }), given))[0]?.kind).toBe("running");
      expect(docker.calls.flat()).not.toContain("mission-scenarios");
    });

    it("置けなければ記録に残し、会話は始める", async () => {
      const docker = fakeDocker();
      docker.scripts["mission-scenarios"] = bad(1, "ミッションシナリオを置けません");
      const problems: string[] = [];
      expect((await process(manager(docker, { usesMissionScenarios: () => true, onProblem: (reason: string) => problems.push(reason) }), mission))[0]?.kind).toBe("running");
      expect(problems).toEqual(["mission_scenarios_not_placed"]);
    });

    it.each([
      ["どちらも On", [{ name: "mission_scenarios", on: true }, { name: "development_start", on: true }], missionScenarioFiles],
      ["development_start だけ Off", [{ name: "mission_scenarios", on: true }, { name: "development_start", on: false }], withoutDevelopment],
      ["どちらも Off", [{ name: "mission_scenarios", on: false }, { name: "development_start", on: false }], {}],
      ["応答に無い", [], {}],
    ])("runCommand: ハートビートで受けたトグルで、置く手順書を決める: %s", async (_name, flags, files) => {
      h = await createStridedHarness({ server: { interval: 60 }, state: { machine_id: MACHINE_ID } });
      const server = h.server;
      const docker = fakeDocker();
      server.featureFlags = flags;
      server.sessionInstructions = [mission];
      server.enabledTeams = [TEAM];
      await writeFile(join(h.dir, "nd-runtime.mjs"), "// runtime");
      h.start({ collector: createCollectorContext(docker.runner, {}, join(h.dir, "nd-runtime.mjs")) });
      await h.runUntil(() => server.sessionReports.some((r) => r.kind === "running"));
      expect(placedIn(docker)).toEqual([files]);
    });
  });

  it("相談のコンテナに、差分を読むリポジトリとブランチのラベルを付ける（#819）", async () => {
    const docker = fakeDocker();
    await process(manager(docker), consulting({ branch: "notes" }));
    expect(docker.containers.get(NAMES.container)?.labels).toMatchObject({ "dev.nd-factory.consult-repo": "acme/notes", "dev.nd-factory.consult-branch": "notes" });
  });

  it("ラベルの無い前の相談のコンテナは、始め直すときに作り直す（#819）", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, consulting());
    const made = docker.containers.get(NAMES.container) as { labels: Record<string, string> };
    delete made.labels["dev.nd-factory.consult-repo"];
    await process(m, consulting({ kind: "stop", generation: 2 }));
    await process(m, consulting({ generation: 3 }));
    expect(docker.containers.get(NAMES.container)?.labels).toHaveProperty("dev.nd-factory.consult-repo", "acme/notes");
  });

  it("GitHub・Codex・Kiro のログインの無い前の相談のコンテナは、作業場所を残したまま、始め直すときに作り直す（#2420）", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, consulting());
    const made = docker.containers.get(NAMES.container) as { args: string[] };
    made.args = made.args.filter((arg) => !/volume-subpath=(gh|codex|kiro)$/.test(arg));
    docker.calls.length = 0;
    await process(m, consulting({ kind: "stop", generation: 2 }));
    expect(await process(m, consulting({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
    expect(mountsOf(docker.containers.get(NAMES.container)?.args ?? []).filter((mount) => /volume-subpath=(gh|codex|kiro)$/.test(mount))).toHaveLength(3);
    expect(docker.calls.filter((c) => c[0] === "volume" && c[1] === "rm" && c.includes(NAMES.work))).toEqual([]);
    // 新しい形のコンテナは、作り直さない
    docker.calls.length = 0;
    await process(m, consulting({ kind: "stop", generation: 4 }));
    await process(m, consulting({ generation: 5 }));
    expect(sessionCreates(docker)).toEqual([]);
  });

  it("theme.md がまだ無いテーマでは、案を置くフォルダを Claude Code の起動に渡す（#819）", async () => {
    const docker = fakeDocker();
    await process(manager(docker), consulting({ consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: true, folder: "themes/2026-01-02-support" } }));
    expect(docker.calls.filter((c) => c[0] === "exec").some((c) => c.join(" ").endsWith(`start ${SES} acme/notes thm_01890a5d-ac96-774b-bcce-0000000000c1 themes/2026-01-02-support`))).toBe(true);
  });

  it("始めるときに、private の確かめを頼まない", async () => {
    const docker = fakeDocker();
    expect(await process(manager(docker), consulting())).toMatchObject([{ kind: "running" }]);
    expect(docker.calls.find((c) => c.includes("access"))?.slice(-2)).toEqual(["access", "acme/notes"]);
  });

  it("相談を削除すると、会話の受け渡しの場所も消してから知らせる。ふつうのセッションでは消さない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, consulting());
    expect(await process(m, consulting({ kind: "delete", generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "deleted" }]);
    expect(oneOffs(docker).at(-1)?.step).toBe("forget");
    await process(m, instruction({ session_id: SES2 }));
    await process(m, instruction({ session_id: SES2, kind: "delete", generation: 2 }));
    expect(oneOffs(docker).filter((s) => s.step === "forget")).toHaveLength(1);
  });
});

describe("相談の差分の上限（#819）", () => {
  const raw = (files: object[]) => JSON.stringify({ commit: "a".repeat(40), base: "b".repeat(40), behind: false, files });
  const file = (n: number, patch: string | null = "@@ -1 +1 @@\n-a\n+b\n", cut = false) => ({ path: `doc/${n}.md`, change: "modified", patch, cut });

  it("上限の中なら全部を載せ、文字でないファイルは patch を null のまま載せる", () => {
    expect(diffOf(raw([file(1), file(2, null)]))).toEqual({ commit: "a".repeat(40), base: "b".repeat(40), behind: false, complete: true, files: [{ path: "doc/1.md", change: "modified", patch: "@@ -1 +1 @@\n-a\n+b\n" }, { path: "doc/2.md", change: "modified", patch: null }] });
    expect(diffOf("null")).toBeNull();
    expect(diffOf("{")).toBeUndefined();
  });

  it("ファイルの数・本文の合計・1 つのファイルの大きさのどれかが上限を超えたら、そこから先の本文を載せず、全部ではないと記す", () => {
    const many = diffOf(raw(Array.from({ length: 101 }, (_, n) => file(n))));
    expect([many?.complete, many?.files.length]).toEqual([false, 100]);
    const large = diffOf(raw([file(1, `@@ -1 +1 @@\n+${"あ".repeat(70_000)}\n`), file(2)]));
    expect([large?.complete, large?.files.map((f) => f.patch === null)]).toEqual([false, [true, true]]);
    expect(diffOf(raw([file(1, null, true)]))?.complete).toBe(false);
  });
});
