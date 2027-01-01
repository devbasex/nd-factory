import type { SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it, vi } from "vitest";
import type { SessionManager } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, SES } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, sessionCreates } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("前のセッションから続ける（#1162）", () => {
  const BODY = "---\nstatus: active\n---\n# 引継ぎ\n";
  const HANDED = { repository: "acme/web", name: "organizer-acme", body: BODY };
  const placed = (docker: FakeDocker) => docker.inputs.filter((c) => c.args.includes("handoff")).map((c) => ({ args: c.args.slice(c.args.indexOf("handoff")), input: c.input, user: c.args.includes("--user") }));

  it("リポジトリの後、シークレットの前に受け取り、同じリポジトリの clone へ会話の利用者の権限で、本文を標準入力だけで渡して置く", async () => {
    const docker = fakeDocker();
    const steps: string[] = [];
    const asked: unknown[] = [];
    const receiveHandoff = async (session: unknown) => {
      asked.push(session);
      return HANDED;
    };
    const m: SessionManager = manager(docker, { receiveHandoff, receiveSecrets: async () => [], onReport: () => steps.push(...m.reports().flatMap((r) => (r.kind === "step" ? [r.step] : []))) });
    expect(await process(m, instruction({ handoff: true, secrets: true }))).toEqual([{ ...DONE, kind: "running" }]);
    expect(steps).toEqual(["image", "access", "project_image", "container", "repository", "handoff", "secrets", "claude"]);
    expect(asked).toEqual([{ session_id: SES, generation: 1 }]);
    expect(placed(docker)).toEqual([{ args: ["handoff", "acme/web", "organizer-acme"], input: BODY, user: false }]);
    expect(docker.calls.flat().join(" ")).not.toContain("# 引継ぎ");
  });

  it("続きから始めないセッションは、受け取らずに段階を飛ばす", async () => {
    const docker = fakeDocker();
    const asked = vi.fn(async () => HANDED);
    expect(await process(manager(docker, { receiveHandoff: asked }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect([asked.mock.calls.length, placed(docker)]).toEqual([0, []]);
  });

  it("渡されないか、置けなくても、セッションは始め、記録に残す", async () => {
    for (const over of [{ receiveHandoff: async () => null }, { receiveHandoff: async () => Promise.reject(new Error("x")) }, { receiveHandoff: async () => HANDED, broken: true }]) {
      const docker = fakeDocker();
      if ("broken" in over) docker.scripts["handoff"] = bad(1, "引継ぎ文書を置けません");
      const problems: string[] = [];
      expect(await process(manager(docker, { ...over, onProblem: (code: string) => problems.push(code) }), instruction({ handoff: true }))).toEqual([{ ...DONE, kind: "running" }]);
      expect(problems).toContain("session_handoff_not_placed");
      expect(docker.calls.some((c) => c.includes("start") && c.includes(SES))).toBe(true);
    }
  });
});


describe("別の PC から移ってきたセッション（#2349）", () => {
  /** 受け取りと確かめの偽物。呼ばれた順を `docker.calls` と並べて残す */
  const arrival = (docker: FakeDocker, over: { restore?: () => Promise<void>; granted?: boolean } = {}) => ({
    receive: () => void docker.calls.push(["carry", "receive"]),
    restore: async () => {
      docker.calls.push(["carry", "restore"]);
      await over.restore?.();
    },
    claim: async () => {
      docker.calls.push(["carry", "claim"]);
      return over.granted ?? true;
    },
    release: async () => undefined,
    forget: async () => void docker.calls.push(["carry", "forget"]),
  });
  const stepsOf = (docker: FakeDocker): string[] => docker.calls.flatMap((c) => (c[0] === "carry" ? [c.join(" ")] : c.includes("/opt/nd-session/session.sh") ? [String(c[c.indexOf("/opt/nd-session/session.sh") + 1])] : []));

  it("作業場所を作り直してから取得し、NDF を新しくしてコピーを戻し、起こす直前に確かめる", async () => {
    const docker = fakeDocker();
    const steps: string[] = [];
    const m: SessionManager = manager(docker, { carryIn: arrival(docker), onReport: () => steps.push(...m.reports().flatMap((r) => (r.kind === "step" ? [r.step] : []))) });
    expect(await process(m, instruction({ carry: true }))).toEqual([{ ...DONE, kind: "running" }]);
    expect(steps).toEqual(["image", "access", "project_image", "container", "repository", "carry", "claude"]);
    expect(stepsOf(docker).filter((one) => !/^\d+$/.test(one))).toEqual(["carry forget", "carry receive", "init", "access", "project-dockerfile", "fresh-work", "clone", "update-ndf", "carry restore", "session-skills", "plugins-keep", "carry claim", "start"]);
  });

  it("この PC に前のコンテナが残っていれば、消して作り直し、作業場所のボリュームは消さない", async () => {
    const docker = fakeDocker();
    const m = manager(docker, { carryIn: arrival(docker) });
    await process(m, instruction());
    docker.calls.length = 0;
    await process(m, instruction({ carry: true, generation: 2 }));
    const order = docker.calls.map((c) => c.join(" "));
    expect(order.indexOf(`rm --force ${NAMES.container}`)).toBeLessThan(order.findIndex((c) => c.includes("fresh-work")));
    expect(sessionCreates(docker)).toHaveLength(1);
    expect(order.some((c) => c.startsWith("volume rm"))).toBe(false);
  });

  it("作業場所を作り直せなければ、出力（ファイルの名前が混ざる）を知らせに載せずに失敗にする", async () => {
    const docker = fakeDocker();
    docker.scripts["fresh-work"] = bad(1, "mv: cannot move secret-plan.md");
    expect(await process(manager(docker, { carryIn: arrival(docker) }), instruction({ carry: true }))).toEqual([{ ...DONE, kind: "failed", step: "container", problem: { code: "carry_failed", text: "" } }]);
  });

  it("確かめで断られたら、ふつうのセッションも相談も起こさない", async () => {
    for (const over of [{}, { consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } }] as Partial<SessionInstruction>[]) {
      const docker = fakeDocker();
      expect(await process(manager(docker, { carryIn: arrival(docker, { granted: false }) }), instruction(over))).toEqual([{ ...DONE, kind: "failed", step: "claude", problem: { code: "claim_failed", text: "" } }]);
      expect(stepsOf(docker)).not.toContain("start");
    }
  });

  it("受け取る仕組みが無ければ、コピーの無いまま始めない", async () => {
    const docker = fakeDocker();
    expect(await process(manager(docker), instruction({ carry: true }))).toMatchObject([{ kind: "failed", problem: { code: "carry_failed" } }]);
    expect(stepsOf(docker)).not.toContain("start");
  });
});
