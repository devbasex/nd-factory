import type { CloudTokens, SessionInstruction } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it, vi } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { sessionNames, type SessionManager } from "../src/session-containers.ts";
import { MACHINE_ID } from "./support.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, sessionCreates } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("クラウドの CLI（#872・#1440）", () => {
  const builds = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "build");
  const cloud = (over: Partial<SessionInstruction> = {}) => instruction({ secrets: true, clis: ["aws"], ...over });
  const clisRuns = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "exec" && c.includes("bash") && c.includes("/opt/nd-session/clis.sh"));

  it("要るセッションも同じイメージから作り、Claude Code を起こす前に、root で clis.sh に AI の CLI と要るクラウドの CLI を渡して入れる。重ねる層は組み立てない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction({ session_id: SES2 }));
    const plain = docker.calls.find((c) => c[0] === "create" && c.includes(sessionNames(SES2, MACHINE_ID).container))?.at(-1);

    expect(await process(m, cloud({ clis: ["aws", "gcloud"] }))).toEqual([{ ...DONE, kind: "running" }]);
    expect(builds(docker)).toHaveLength(2);
    const [made] = sessionCreates(docker);
    expect(made?.at(-1)).toBe(plain);
    expect(made?.some((arg) => arg.includes(".clis"))).toBe(false);
    expect(clisRuns(docker).at(-1)).toEqual(["exec", "--interactive", "--user", "0", NAMES.container, "bash", "/opt/nd-session/clis.sh", "claude", "codex", "aws", "gcloud"]);
    // コンテナの権限は、CLI の無いセッションと同じ
    expect(made).toEqual(expect.arrayContaining(["--cap-drop", "ALL", "no-new-privileges"]));
    expect(made).not.toContain("--cap-add");
  });

  it("CLI の要るようになった再開でも、コンテナを作り直さない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction({ secrets: true }));
    for (const generation of [2, 3]) expect(await process(m, cloud({ generation, clis: ["aws", "gcloud"] }))).toMatchObject([{ kind: "running" }]);
    expect(sessionCreates(docker)).toHaveLength(1);
    expect(docker.calls.some((c) => c[0] === "rm")).toBe(false);
  });

  it("クラウドの CLI を入れられなくても、記録に残して始める", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args.includes("aws") && args.includes("/opt/nd-session/clis.sh") ? bad(1, "用意できなかった CLI: aws") : await docker.runner(args, opts));
    expect(await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), cloud())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["session_cli_not_updated"]);
  });
});

describe("クラウドの証明（#1020）", () => {
  const cloudCalls = (docker: FakeDocker) => docker.calls.flatMap((c) => (c.includes("cloud") ? [c.at(-1)] : []));

  it("渡すと決めたセッションは、リポジトリの後、Claude の前に受け取り、受け取れなければ Claude を起動せずに secrets_unavailable にする", async () => {
    const docker = fakeDocker();
    const order: string[] = [];
    docker.scripts["start"] = () => {
      order.push("start");
      return ok();
    };
    const receiveCloudTokens = vi.fn(async (session: { session_id: string; generation: number }) => {
      order.push(`receive ${session.session_id}#${session.generation}`);
      return true;
    });
    expect(await process(manager(docker, { receiveCloudTokens }), instruction({ cloud_tokens: true }))).toEqual([{ ...DONE, kind: "running" }]);
    expect(order).toEqual([`receive ${SES}#1`, "start"]);

    const failing = fakeDocker();
    const [report] = await process(manager(failing, { receiveCloudTokens: async () => Promise.reject(new Error("x")) }), instruction({ cloud_tokens: true }));
    expect(report).toMatchObject({ kind: "failed", step: "secrets", problem: { code: "secrets_unavailable" } });
    expect(failing.calls.some((c) => c.includes("start") && c.includes(SES))).toBe(false);
  });

  it("渡さないセッションは受け取らない。止める・削除する・始め直すときは入れ替えをやめる", async () => {
    const docker = fakeDocker();
    const receiveCloudTokens = vi.fn(async () => true);
    const forgotten: string[] = [];
    const m = manager(docker, { receiveCloudTokens, forgetCloudTokens: (id: string) => forgotten.push(id) });
    await process(m, instruction());
    await process(m, instruction({ generation: 2, kind: "stop" }));
    await process(m, instruction({ generation: 3, kind: "delete" }));
    expect([receiveCloudTokens.mock.calls.length, forgotten]).toEqual([0, [SES, SES, SES]]);
  });

  it("動いているコンテナで始め直すときは、前に渡した証明を消す。渡さないなら、前の版の手順で消せなくても始める", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    await process(m, instruction());
    await process(m, instruction({ generation: 2 }));
    expect(cloudCalls(docker)).toEqual(["remove"]);
    docker.scripts["cloud"] = bad(2, "知らない手順: cloud");
    expect(await process(m, instruction({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
    const [report] = await process(m, instruction({ generation: 4, cloud_tokens: true }));
    expect(report).toMatchObject({ kind: "failed", step: "secrets", problem: { code: "secrets_unavailable" } });
  });

  it("証明の入れ替えは、値を載せずに仕事へ頼み、書く間だけ本体が値を持つ", async () => {
    const docker = fakeDocker();
    const asked: unknown[] = [];
    let done = true;
    const tokens: CloudTokens = { expires_at: "2026-12-17T01:00:00.000Z", aws: { token: "acme-cloud-token-1", role_arn: "arn:aws:iam::123456789012:role/acme-deploy", session_name: SES } };
    const m: SessionManager = manager(docker, {
      jobs: {
        place_documents: async () => true,
        renew_cloud_tokens: async (params: object) => {
          asked.push({ ...params, held: m.values.receivedCloudTokens(SES) });
          return done;
        },
      },
    });
    expect(await m.placeCloudTokens(SES, tokens)).toBe(true);
    expect(await m.placeCloudTokens(SES, null)).toBe(true);
    done = false;
    expect(await m.placeCloudTokens(SES, tokens)).toBe(false);
    expect(asked).toEqual([{ session_id: SES, tokens: "received", held: tokens }, { session_id: SES, tokens: "none", held: null }, { session_id: SES, tokens: "received", held: tokens }]);
    expect(m.values.receivedCloudTokens(SES)).toBeNull();
    expect(docker.calls).toEqual([]);
  });
});
