import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, UNSAVED } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("自分の作っていないもの", () => {
  it("同じ名前の、ラベルの無いコンテナとボリュームに触れない", async () => {
    for (const put of [(d: FakeDocker) => d.containers.set(NAMES.container, { running: true, labels: {}, args: [] }), (d: FakeDocker) => d.volumes.set(NAMES.work, {})]) {
      const docker = fakeDocker();
      put(docker);
      const m = manager(docker);
      const reports = await process(m, instruction(), instruction({ kind: "delete", generation: 2, confirmed: UNSAVED }));
      expect(reports.at(-1)).toMatchObject({ kind: "failed", problem: { code: "name_taken" } });
      expect(docker.calls.filter((c) => ["start", "stop", "rm"].includes(c[0] ?? "") && c.includes(NAMES.container))).toEqual([]);
      expect(docker.calls.filter((c) => c[0] === "volume" && c[1] === "rm")).toEqual([]);
    }
  });

  it("ほかのマシンの登録が作ったコンテナも、自分のものとみなさない", async () => {
    const docker = fakeDocker();
    await process(manager(docker), instruction());
    expect(await process(manager(docker, { machineId: "mch_01890a5d-ac96-774b-bcce-0000000000ff" }), instruction({ kind: "stop" }))).toMatchObject([{ kind: "failed", problem: { code: "name_taken" } }]);
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
  });
});

describe("停止したときの未保存の変更（#991）", () => {
  it.each([
    ["残っていれば数を添える", ok(JSON.stringify(UNSAVED)), { unsaved: UNSAVED }],
    ["数えられなければ、数えられなかったと添える", bad(1, "fatal"), { unsaved: { changes: 0, commits: 0, stashes: 0, unknown: true } }],
    ["残っていなければ何も添えない", ok(JSON.stringify({ changes: 0, commits: 0, stashes: 0, unknown: false })), {}],
  ])("%s", async (_name, counted, added) => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    docker.scripts["unsaved"] = counted;
    expect(await process(m, instruction({ kind: "stop", generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "stopped", ...added }]);
    expect(docker.containers.get(NAMES.container)?.running).toBe(false);
  });
});

describe("止める前の支度で済まなかったもの（#1494）", () => {
  const LEFT = { unpushed: [{ repository: "web", branch: "main", reason: "protected" as const }], runs: [12] };
  it.each([
    ["止める手順が出した残りを、止まった知らせに添える", ok(`left: ${JSON.stringify(LEFT)}\n`), { left: LEFT }],
    ["中断しなかったスーパーバイザーだけでも添える", ok(`left: ${JSON.stringify({ unpushed: [], runs: [], queue: true })}\n`), { left: { unpushed: [], runs: [], queue: true } }],
    ["区切れなかったサブリポジトリの実行だけでも添える", ok(`left: ${JSON.stringify({ unpushed: [], runs: [], sub_runs: [{ repository: "tools", issue: 7 }] })}\n`), { left: { unpushed: [], runs: [], sub_runs: [{ repository: "tools", issue: 7 }] } }],
    ["引継ぎ文書を直さなかった会話だけでも添える", ok(`left: ${JSON.stringify({ unpushed: [], runs: [], handoff_missed: ["organizer"] })}\n`), { left: { unpushed: [], runs: [], handoff_missed: ["organizer"] } }],
    ["引継ぎ文書の支度ができなかったことだけでも添える", ok(`left: ${JSON.stringify({ unpushed: [], runs: [], handoff_skipped: "unsupported" })}\n`), { left: { unpushed: [], runs: [], handoff_skipped: "unsupported" } }],
    ["残りが空なら何も添えない", ok(`left: ${JSON.stringify({ unpushed: [], runs: [] })}\n`), {}],
    ["読めない行は添えず、止めることは続ける", ok("left: {broken\n"), {}],
  ])("%s", async (_name, ended, added) => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    docker.scripts["stop"] = ended;
    expect(await process(m, instruction({ kind: "stop", generation: 2 }))).toEqual([{ ...DONE, generation: 2, kind: "stopped", ...added }]);
    expect(docker.containers.get(NAMES.container)?.running).toBe(false);
  });
});

describe("削除", () => {
  const started = async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const m = manager(docker);
    await process(m, instruction());
    return { docker, m, remove: async (confirmed: SessionInstruction["confirmed"] = null, generation = 2) => await process(m, instruction({ kind: "delete", generation, confirmed })) };
  };

  it("失うものが無ければ、コンテナとセッションのボリュームを消し、認証ボリュームは残す", async () => {
    const at = await started();
    expect(await at.remove()).toEqual([{ ...DONE, generation: 2, kind: "deleted" }]);
    expect([...at.docker.containers.keys()]).toEqual(["nd-relay-collector"]);
    expect([...at.docker.volumes.keys()]).toEqual(["nd-relay", NAMES.auth]);
    // 消し終えた後にもう一度受けても、同じ結果になる
    expect(await at.remove(null, 3)).toEqual([{ ...DONE, generation: 3, kind: "deleted" }]);
  });

  it("未保存の変更があれば、確認なしに消さない。人が見た中身と同じときだけ消す", async () => {
    const at = await started();
    at.docker.scripts["unsaved"] = ok(JSON.stringify(UNSAVED));
    expect(await at.remove()).toEqual([{ ...DONE, generation: 2, kind: "unsaved", state: "running", unsaved: UNSAVED }]);
    expect(await at.remove({ ...UNSAVED, commits: 0 }, 3)).toMatchObject([{ kind: "unsaved" }]);
    expect(at.docker.containers.get(NAMES.container)?.running).toBe(true);
    expect(at.docker.volumes.has(NAMES.work)).toBe(true);
    expect(await at.remove(UNSAVED, 4)).toMatchObject([{ kind: "deleted" }]);
  });

  it.each([
    ["動いているまま断ったら、入れ替えを続ける", true, null, "unsaved", false],
    ["止まっていれば、断っても入れ替えをやめる", false, null, "unsaved", true],
    ["動いていて削除が進めば、入れ替えをやめる", true, UNSAVED, "deleted", true],
  ] as const)("クラウドの証明: %s（#3054）", async (_name, running, confirmed, kind, stopsRenewal) => {
    const docker = fakeDocker();
    const forgotten: string[] = [];
    const m = manager(docker, { forgetCloudTokens: (id: string) => forgotten.push(id) });
    await process(m, instruction());
    docker.containers.get(NAMES.container)!.running = running;
    docker.scripts["unsaved"] = ok(JSON.stringify(UNSAVED));
    forgotten.length = 0;
    expect(await process(m, instruction({ kind: "delete", generation: 2, confirmed }))).toMatchObject([{ kind }]);
    expect(forgotten.includes(SES)).toBe(stopsRenewal);
  });

  it("クラウドの証明: 作業のボリュームが無くても、削除が進めば入れ替えをやめる（#3054）", async () => {
    const docker = fakeDocker();
    const forgotten: string[] = [];
    const m = manager(docker, { forgetCloudTokens: (id: string) => forgotten.push(id) });
    await process(m, instruction());
    docker.volumes.delete(NAMES.work);
    forgotten.length = 0;
    expect(await process(m, instruction({ kind: "delete", generation: 2 }))).toMatchObject([{ kind: "deleted" }]);
    expect(forgotten).toContain(SES);
  });

  it("調べられないときも、確認なしに消さない", async () => {
    const at = await started();
    for (const result of [bad(1, "fatal"), ok("読めない")]) {
      at.docker.scripts["unsaved"] = result;
      expect(await at.remove(null, 2)).toMatchObject([{ kind: "unsaved", unsaved: { unknown: true } }]);
    }
    expect(at.docker.volumes.has(NAMES.work)).toBe(true);
  });

  it("数えてから止めるまでに変更が増えたら、止めただけで消さない", async () => {
    const at = await started();
    let count = 0;
    at.docker.scripts["unsaved"] = () => ok(JSON.stringify({ changes: (count += 1) - 1, commits: 0, stashes: 0, unknown: false }));
    expect(await at.remove()).toEqual([{ ...DONE, generation: 2, kind: "unsaved", state: "stopped", unsaved: { changes: 1, commits: 0, stashes: 0, unknown: false } }]);
    expect(at.docker.volumes.has(NAMES.work)).toBe(true);
  });
});
