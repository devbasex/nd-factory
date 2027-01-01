import { join } from "node:path";
import type { DefaultBranchFacts, DefaultBranchWanted } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, describe, expect, it } from "vitest";
import { createCollectorContext } from "../src/collect.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { createDefaultBranchReader, readDefaultBranch, recommendPhase } from "../src/default-branches.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";

// 最初の 1 件の案内を開いた会話がある間の、既定のブランチの承認の範囲の読み取り（#4014）。コンテナの中のコマンドは偽物

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1" as DefaultBranchWanted["session_id"];
const WANTED: DefaultBranchWanted = { session_id: SES, repository: "acme/web" };
const MINUTE = 60_000;

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
/** GitHub の既定のブランチの答え。project は .ndf/project.json の中身 */
const github = (project: object | string | null, entries = 1): CommandResult =>
  ok(JSON.stringify({ data: { repository: { ndf: entries === 0 ? null : { entries: Array.from({ length: entries }, () => ({ name: "a" })) }, project: project === null ? null : { text: typeof project === "string" ? project : JSON.stringify(project), isTruncated: false } } } }));
const readOf = async (result: CommandResult) => await readDefaultBranch(async () => result, "acme/web");
const TRUNK = { production: "main", base: "main" };
const withEnvironments = (...deploy_environments: object[]) => ({ branch_strategy: { branches: TRUNK, deploy_environments } });

describe("既定のブランチを読む", () => {
  it.each([
    [".ndf/ が無い", github(null, 0), { ndf: false, approval_elsewhere: false }],
    [".ndf/ はあるが、project.json が無い", github(null), { ndf: true, approval_elsewhere: false }],
    ["phase がある", github({ phase: "early" }), { ndf: true, phase: "early", approval_elsewhere: false }],
    ["どちらも無い", github({ branch_strategy: { branches: TRUNK } }), { ndf: true, approval_elsewhere: false }],
    ["ベースと本番のブランチが別", github({ branch_strategy: { branches: { production: "main", base: "develop" } } }), { ndf: true, approval_elsewhere: true }],
    ["本番の環境に、承認が要らないと書いてある", github(withEnvironments({ channel: "production", approval: false })), { ndf: true, approval_elsewhere: true }],
    ["本番の環境の 1 つに、承認が要ると書いてある", github(withEnvironments({ channel: "production", approval: true }, { channel: "production" })), { ndf: true, approval_elsewhere: true }],
    ["本番の環境の一部にだけ、承認が要らないと書いてある", github(withEnvironments({ channel: "production", approval: false }, { channel: "production" })), { ndf: true, approval_elsewhere: false }],
    ["ほかのブランチの環境にだけ書いてある", github(withEnvironments({ branch: "stg", channel: "production", approval: true })), { ndf: true, approval_elsewhere: false }],
    ["phase が知らない値", github({ phase: "beta" }), { ndf: true }],
    ["project.json が JSON でない", github("{"), { ndf: true }],
  ])("%s", async (_name, result, want) => {
    expect(await readOf(result)).toEqual(want);
  });

  it.each([
    ["gh が失敗した", { code: 1, stdout: "", stderr: "HTTP 502" }],
    ["リポジトリが見えない", ok(JSON.stringify({ data: { repository: null } }))],
    ["答えが JSON でない", ok("<html>")],
  ])("%sら、読めなかったことを返す", async (_name, result) => {
    expect(await readOf(result)).toBeNull();
  });

  it("設定のほかの中身は返さない", async () => {
    const facts = await readOf(github({ phase: "initial", issues: { repo: "acme/secret-plan" }, branch_strategy: { branches: TRUNK } }));
    expect(JSON.stringify(facts)).not.toContain("secret-plan");
  });

  it.each([
    ["勧める値", ok(JSON.stringify({ items: [{ recommended: { value: "initial", why: "跡が無い" } }] })), { value: "initial" }],
    ["勧めないこと", ok(JSON.stringify({ items: [{ recommended: { value: null, why: "調べきれない" } }] })), { value: null }],
    ["調べられなかったこと", { code: 1, stdout: "", stderr: "" }, null],
  ])("ndf project phase の%sを読む", async (_name, result, want) => {
    expect(await recommendPhase(async () => result)).toEqual(want);
  });
});

describe("頼まれている間の繰り返し", () => {
  const settled = async (): Promise<void> => await new Promise((resolve) => setImmediate(resolve));
  function setup(facts: () => DefaultBranchFacts | null) {
    const calls = { reads: 0, recommends: 0, changes: 0 };
    const reader = createDefaultBranchReader({
      jobs: {
        read_default_branch: async () => {
          calls.reads += 1;
          return facts();
        },
        recommend_phase: async () => {
          calls.recommends += 1;
          return { value: "initial" };
        },
      },
      onChanged: () => void (calls.changes += 1),
    });
    const poll = async (at: number) => {
      reader.poll(at);
      await settled();
      const results = reader.results();
      reader.sent(results);
      return results.map((result) => result.facts);
    };
    return { calls, reader, poll };
  }

  it("頼まれている間だけ 1 分に 1 回読み、頼みが無くなったら読まない", async () => {
    const { calls, reader, poll } = setup(() => ({ ndf: true, phase: "early", approval_elsewhere: false }));
    await poll(0);
    expect(calls.reads).toBe(0);
    reader.accept([WANTED]);
    for (const at of [MINUTE, MINUTE + 5_000, 2 * MINUTE - 1, 2 * MINUTE]) await poll(at);
    expect(calls.reads).toBe(2);
    reader.accept([]);
    await poll(4 * MINUTE);
    expect(calls.reads).toBe(2);
  });

  it("毎回の結果を返し、すぐ送るよう知らせるのは変わったときだけにする", async () => {
    let phase: DefaultBranchFacts["phase"] = "early";
    const { calls, reader, poll } = setup(() => ({ ndf: true, phase, approval_elsewhere: false }));
    reader.accept([WANTED]);
    expect(await poll(0)).toHaveLength(1);
    expect(await poll(MINUTE)).toHaveLength(1);
    expect(calls.changes).toBe(1);
    phase = "production";
    await poll(2 * MINUTE);
    expect(calls.changes).toBe(2);
  });

  it("勧める値は、範囲が決まっていない間だけ添え、1 回だけ調べる", async () => {
    let facts: DefaultBranchFacts = { ndf: true, approval_elsewhere: false };
    const { calls, reader, poll } = setup(() => facts);
    reader.accept([WANTED]);
    expect(await poll(0)).toEqual([{ ...facts, phase_recommended: "initial" }]);
    expect(await poll(MINUTE)).toEqual([{ ...facts, phase_recommended: "initial" }]);
    expect(calls.recommends).toBe(1);
    const other = setup(() => facts);
    facts = { ndf: true, phase: "early", approval_elsewhere: false };
    other.reader.accept([WANTED]);
    expect(await other.poll(0)).toEqual([facts]);
    expect(other.calls.recommends).toBe(0);
  });

  it("読めなかったときは、勧める値も添えない", async () => {
    let facts: DefaultBranchFacts | null = { ndf: true, approval_elsewhere: false };
    const { reader, poll } = setup(() => facts);
    reader.accept([WANTED]);
    await poll(0);
    facts = null;
    expect(await poll(MINUTE)).toEqual([null]);
  });
});

describe("runCommand: 既定のブランチの承認の範囲", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  it("作業場所に .ndf/ と phase があっても、既定のブランチに無ければ、無いと報告する", async () => {
    const commands: string[] = [];
    const docker: CommandRunner = async (args) => {
      const all = args.join(" ");
      if (args[0] === "version") return ok("29.0.0");
      if (args[0] === "ps") return ok(`${SES} running`);
      if (args[0] !== "exec") return { code: 1, stdout: "", stderr: "No such volume" };
      if (all.includes("HEAD:.ndf")) {
        commands.push(all);
        return github(null, 0);
      }
      if (all.includes("ndf project phase")) return ok(JSON.stringify({ items: [{ recommended: { value: "initial" } }] }));
      // 渡したシークレットは無い
      if (all.includes("test ! -e")) return ok("");
      // 作業場所のファイルを読めば、まだマージしていない phase が返る
      return ok(JSON.stringify({ phase: "production" }));
    };
    h = await createHarness({ server: { interval: 60 } });
    h.server.defaultBranchesWanted = [WANTED];
    h.start({ collector: createCollectorContext(docker, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker: docker });
    const { server } = h;
    const reads = () => server.heartbeats.flatMap(({ default_branch_reads }) => default_branch_reads ?? []);
    await h.runUntil(() => reads().some(({ facts }) => facts?.phase_recommended !== undefined));
    expect(reads().at(-1)).toEqual({ session_id: SES, facts: { ndf: false, approval_elsewhere: false, phase_recommended: "initial" } });
    expect(commands[0]).toContain("owner=acme");
    expect(commands[0]).toContain("name=web");
  }, 60_000);
});
