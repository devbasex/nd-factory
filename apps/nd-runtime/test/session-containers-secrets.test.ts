import { sessionReport, type SessionInstruction, type SessionSecrets } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it, vi } from "vitest";
import { sealCode } from "@nd-factory/core/sealed-code";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { SessionManager } from "../src/session-containers.ts";
import { createSecretReceiver, maskOf } from "../src/session-secrets.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES } from "./fixtures/fake-docker.ts";
import { DONE, insideOf, instruction, manager, process, sessionCreates } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("シークレット", () => {
  const VALUE = "acme-secret-value-1";
  const GIVEN: SessionSecrets = [{ name: "ACME_TOKEN", kind: "env", value: VALUE }];
  const given = (over: Partial<SessionInstruction> = {}) => instruction({ secrets: true, ...over });
  const placed = (docker: FakeDocker) => docker.inputs.filter((c) => c.args.at(-1) === "secrets").map((c) => JSON.parse(c.input) as unknown);

  it("リポジトリの後、Claude の前に受け取り、標準入力だけで置く。どのコマンドの引数にも値を載せない", async () => {
    const docker = fakeDocker();
    const steps: string[] = [];
    const m: SessionManager = manager(docker, { receiveSecrets: async () => GIVEN, onReport: () => steps.push(...m.reports().flatMap((r) => (r.kind === "step" ? [r.step] : []))) });
    expect(await process(m, given())).toEqual([{ ...DONE, kind: "running" }]);
    expect(steps).toEqual(["image", "access", "project_image", "container", "repository", "secrets", "claude"]);
    expect(placed(docker)).toEqual([GIVEN]);
    expect(docker.calls.flat().join(" ")).not.toContain(VALUE);
    expect(sessionCreates(docker)[0]).toEqual(expect.arrayContaining(["--tmpfs", "/run/nd-secrets:size=64m,mode=0700,uid=1000,gid=1000,noexec,nosuid,nodev"]));
  });

  it("渡す値の無いセッションは、受け取らずに段階を飛ばす", async () => {
    const docker = fakeDocker();
    const asked = vi.fn(async () => GIVEN);
    expect(await process(manager(docker, { receiveSecrets: asked }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect([asked.mock.calls.length, placed(docker)]).toEqual([0, []]);
  });

  it("受け取れないか、置けなければ、Claude を起動せずに secrets_unavailable にする", async () => {
    for (const over of [{ receiveSecrets: async () => Promise.reject(new Error("x")) }, { receiveSecrets: async () => GIVEN, broken: true }]) {
      const docker = fakeDocker();
      if ("broken" in over) docker.scripts["secrets"] = bad(1, `書けません ${VALUE}`);
      const [report] = await process(manager(docker, over), given());
      expect(report).toMatchObject({ kind: "failed", step: "secrets", problem: { code: "secrets_unavailable" } });
      expect(JSON.stringify(report)).not.toContain(VALUE);
      expect(docker.calls.some((c) => c.includes("start") && c.includes(SES))).toBe(false);
    }
  });

  it("起動に失敗した出力に出た値を、伏せてから知らせる", async () => {
    const docker = fakeDocker();
    docker.scripts["start"] = bad(14, `${VALUE.slice(4)}\ntoken=${VALUE} で失敗`);
    const [report] = await process(manager(docker, { receiveSecrets: async () => GIVEN }), given());
    expect(report).toMatchObject({ kind: "failed", problem: { code: "claude_failed", text: "[redacted]\ntoken=[redacted] で失敗" } });
  });

  it("置き場の無い前のコンテナは、作業のボリュームを残して作り直す。値を渡さなければ、そのまま使う", async () => {
    const docker = fakeDocker();
    await process(manager(docker), instruction());
    const old = docker.containers.get(NAMES.container)!;
    old.args = old.args.filter((arg) => arg !== "--tmpfs");
    await process(manager(docker), instruction({ generation: 2 }));
    expect(sessionCreates(docker)).toHaveLength(1);
    expect(await process(manager(docker, { receiveSecrets: async () => GIVEN }), given({ generation: 3 }))).toMatchObject([{ kind: "running" }]);
    expect(sessionCreates(docker)).toHaveLength(2);
    expect(docker.volumes.has(NAMES.work)).toBe(true);
    expect(docker.calls.some((c) => c[0] === "volume" && c[1] === "rm")).toBe(false);
  });

  it("動いているコンテナで始め直すとき、渡す値が無くなっていれば、前の値を消す", async () => {
    const docker = fakeDocker();
    const m = manager(docker, { receiveSecrets: async () => GIVEN });
    await process(m, given());
    await process(m, instruction({ generation: 2 }));
    expect(placed(docker)).toEqual([GIVEN, []]);
    expect((await m.maskOf(SES))?.(VALUE)).toBe(VALUE);
  });

  it("nd ランタイムを起こし直した後は、コンテナの中の置き場から値を読み直して伏せる。読めなければ、その出力を送らせない", async () => {
    const docker = fakeDocker();
    const runner = (result: CommandResult): CommandRunner => async (args, opts) => (args.at(-1)?.includes("secrets.json") ? result : docker.runner(args, opts));
    expect((await manager(docker, { docker: runner(ok(JSON.stringify(GIVEN))) }).maskOf(SES))?.(`a ${VALUE}`)).toBe("a [redacted]");
    expect((await manager(docker, { docker: runner(ok("")) }).maskOf(SES))?.(VALUE)).toBe(VALUE);
    expect(await manager(docker, { docker: runner(bad(1, "")) }).maskOf(SES)).toBeNull();
  });

  it("読み込みのスクリプトを置けたコンテナで始めたら、後から渡した値を読めると知らせる（#1440）", async () => {
    const docker = fakeDocker();
    docker.loader = true;
    expect(await process(manager(docker), instruction())).toEqual([{ ...DONE, kind: "running", live_secrets: true }]);
  });

  describe("動いているセッションへ後から渡す（#1440）", () => {
    const ADDED = "acme-added-value-2";
    const NOW: SessionSecrets = [...GIVEN, { name: "ACME_FILE", kind: "file", value: ADDED }];
    const RUNNING = [{ session_id: SES, state: "running" as const }];
    const wanted = (revision: number) => [{ session_id: SES, generation: 1, revision }];
    const giving = async (over: object = {}) => {
      const docker = fakeDocker();
      const problems: string[] = [];
      const asked: unknown[] = [];
      const m = manager(docker, { receiveSecrets: async () => GIVEN, receiveGivenSecrets: async (s: unknown) => (asked.push(s), { secrets: NOW, revision: 2 }), onProblem: (reason: string) => problems.push(reason), ...over });
      await process(m, given());
      return { docker, m, problems, asked };
    };
    const give = async (m: SessionManager, revision: number, sessions: { session_id: string; state: "running" | "stopped" }[] = RUNNING) => {
      m.giveSecrets(wanted(revision), sessions);
      await m.idle();
      const reports = [...m.reports()];
      for (const report of reports) sessionReport.parse(report);
      m.sent(reports);
      return reports;
    };

    it("今の組のすべてを受け取り、標準入力だけで置き場を入れ替えて、置けた版を知らせる。どのコマンドの引数にも値を載せない", async () => {
      const { docker, m, asked } = await giving();
      expect(await give(m, 2)).toEqual([{ ...DONE, kind: "secrets_placed", revision: 2 }]);
      expect(asked).toEqual([{ session_id: SES, generation: 1 }]);
      expect(placed(docker)).toEqual([GIVEN, NOW]);
      expect(docker.calls.flat().join(" ")).not.toContain(ADDED);
    });

    it("置いた時点から、足した値も前に渡した値も出力から伏せる", async () => {
      const { m } = await giving({ receiveGivenSecrets: async () => ({ secrets: [{ name: "ACME_FILE", kind: "file", value: ADDED }], revision: 2 }) });
      await give(m, 2);
      expect((await m.maskOf(SES))?.(`${VALUE} ${ADDED}`)).toBe("[redacted] [redacted]");
    });

    it("AWS と Google Cloud の設定を含む組は、置く前に、動いているコンテナへ今の clis.sh を置いて root で CLI を 1 つずつ入れる。コンテナは作り直さない", async () => {
      const cloudy: SessionSecrets = [...NOW, { name: "AWS_CONFIG_FILE", kind: "file", value: "[profile acme]" }, { name: "GOOGLE_APPLICATION_CREDENTIALS", kind: "file", value: "{}" }];
      const { docker, m } = await giving({ receiveGivenSecrets: async () => ({ secrets: cloudy, revision: 2 }) });
      const before = docker.calls.length;
      expect(await give(m, 2)).toEqual([{ ...DONE, kind: "secrets_placed", revision: 2 }]);
      const after = docker.calls.slice(before);
      const steps = after.flatMap((c) => (c.at(-1) === "secrets" ? ["secrets"] : c.includes("bash") && c.includes("/opt/nd-session/clis.sh") ? [c.slice(c.indexOf("bash")).join(" ")] : c.includes("/opt/nd-session/clis.sh") ? ["clis.sh"] : []));
      expect(steps).toEqual(["clis.sh", "bash /opt/nd-session/clis.sh aws", "bash /opt/nd-session/clis.sh gcloud", "secrets"]);
      expect(after.filter((c) => c.includes("/opt/nd-session/clis.sh")).every((c) => c.includes("--user") && c.includes("0"))).toBe(true);
      expect(after.some((c) => ["create", "rm", "stop", "build"].includes(c[0] ?? ""))).toBe(false);
    });

    it("始めるときも後から渡すときも、置き場を入れ替えた後に知らせる。置けなければ知らせない（#2440）", async () => {
      const seen: [string, number][] = [];
      let docker: ReturnType<typeof fakeDocker> | null = null;
      const made = await giving({ onSecretsPlaced: (id: string) => seen.push([id, docker === null ? 0 : placed(docker).length]) });
      docker = made.docker;
      expect(seen).toEqual([[SES, 0]]);
      await give(made.m, 2);
      expect(seen.at(-1)).toEqual([SES, 2]);
      docker.scripts["secrets"] = bad(1, "");
      await give(made.m, 3);
      expect(seen).toHaveLength(2);
    });

    it("外から打つ ndf は、引数に値を載せず、失敗の出力から渡した値を伏せる。渡した値が分からなければ出力を使わない（#2440）", async () => {
      const quoted = 'acme-"quoted"-value';
      const secrets: SessionSecrets = [{ name: "REDMINE_API_KEY", kind: "env", value: quoted }];
      const docker = fakeDocker();
      const calls: string[][] = [];
      const runner: CommandRunner = async (args, opts) => {
        if (args.at(-1)?.includes("secrets.json")) return bad(1, "");
        if (insideOf(args.slice(2))[0] !== "ndf") return docker.runner(args, opts);
        calls.push([...args]);
        return { code: 2, stdout: JSON.stringify({ cause: { kind: "invalid", detail: `失敗: ${quoted}` } }), stderr: `key ${quoted}` };
      };
      const m = manager(docker, { docker: runner, receiveSecrets: async () => secrets });
      await process(m, given());
      const failed = await m.runnerOf(SES, "ndf")(["ask", "list"]);
      expect(failed).toEqual({ code: 2, stdout: JSON.stringify({ cause: { kind: "invalid", detail: "失敗: [redacted]" } }), stderr: "key [redacted]" });
      expect(calls.flat().join(" ")).not.toContain(quoted);
      expect(await manager(docker, { docker: runner }).runnerOf(SES, "ndf")(["ask", "list"])).toEqual({ code: 2, stdout: expect.not.stringContaining("quoted"), stderr: "" });
    });

    it("要らない組では CLI を入れに行かない", async () => {
      const { docker, m } = await giving();
      const before = docker.calls.length;
      await give(m, 2);
      expect(docker.calls.slice(before).some((c) => c.includes("/opt/nd-session/clis.sh"))).toBe(false);
    });

    it("CLI を入れられなければ、値は置いて、入れられなかった CLI を知らせに添え、記録に残す", async () => {
      const cloudy: SessionSecrets = [...NOW, { name: "AWS_CONFIG_FILE", kind: "file", value: "[profile acme]" }];
      const docker = fakeDocker();
      const problems: string[] = [];
      const runner: CommandRunner = async (args, opts) => (args.at(-1) === "aws" && args.includes("/opt/nd-session/clis.sh") ? bad(1, "用意できなかった CLI: aws") : await docker.runner(args, opts));
      const m = manager(docker, { docker: runner, receiveSecrets: async () => GIVEN, receiveGivenSecrets: async () => ({ secrets: cloudy, revision: 2 }), onProblem: (reason: string) => problems.push(reason) });
      await process(m, given());
      expect(await give(m, 2)).toEqual([{ ...DONE, kind: "secrets_placed", revision: 2, missing_clis: ["aws"] }]);
      expect(placed(docker).at(-1)).toEqual(cloudy);
      expect(problems).toEqual(["session_cli_not_updated"]);
    });

    it("CLI の失敗した段と終了コードを、知らせと記録の両方に出す。手順のほかの出力（値・URL）は出さない（#3537）", async () => {
      const cloudy: SessionSecrets = [{ name: "AWS_CONFIG_FILE", kind: "file", value: "[profile acme]" }];
      const docker = fakeDocker();
      const problems: unknown[] = [];
      const noise = "curl: https://keys.example.com/lookup?op=get&search=acme [profile acme]";
      const runner: CommandRunner = async (args, opts) => (args.at(-1) === "aws" && args.includes("/opt/nd-session/clis.sh") ? bad(1, `${noise}\n用意できなかった CLI: aws:signature_verify:2\n${noise}`) : await docker.runner(args, opts));
      const m = manager(docker, { docker: runner, receiveSecrets: async () => GIVEN, receiveGivenSecrets: async () => ({ secrets: cloudy, revision: 2 }), onProblem: (reason: string, facts?: unknown) => problems.push({ reason, facts }) });
      await process(m, given());
      const cli_failures = [{ cli: "aws", step: "signature_verify", exit_code: 2 }];
      const reports = await give(m, 2);
      expect(reports).toEqual([{ ...DONE, kind: "secrets_placed", revision: 2, missing_clis: ["aws"], cli_failures }]);
      expect(problems).toEqual([{ reason: "session_cli_not_updated", facts: { session_id: SES, exit_code: 1, cli_failures } }]);
      expect(JSON.stringify([reports, problems])).not.toMatch(/op=get|profile acme/);
    });

    it("同じ版は打ち直さず、動いていないセッションには打たない", async () => {
      const { m, asked } = await giving();
      await give(m, 2);
      expect(await give(m, 2)).toEqual([]);
      expect(await give(m, 3, [{ session_id: SES, state: "stopped" }])).toEqual([]);
      expect(asked).toHaveLength(1);
    });

    it("受け取れないか置けなければ、知らせずに記録に残し、その版は打ち直さない。値は記録に出ない", async () => {
      for (const over of [{ receiveGivenSecrets: async () => Promise.reject(new Error("x")) }, { broken: true }]) {
        const { docker, m, problems, asked } = await giving("broken" in over ? {} : over);
        if ("broken" in over) docker.scripts["secrets"] = bad(1, `書けません ${ADDED}`);
        expect(await give(m, 2)).toEqual([]);
        expect(problems).toEqual(["session_secrets_not_given"]);
        expect(await give(m, 2)).toEqual([]);
        expect(asked.length).toBeLessThanOrEqual(1);
      }
    });
  });

  it("短い値は伏せず、複数行の値は行ごとにも伏せる", () => {
    const mask = maskOf(["short", "line-one-of-key\nline-two-of-key"]);
    expect(mask("short line-two-of-key")).toBe("short [redacted]");
  });
});

describe("シークレットの受け取り", () => {
  const session = { session_id: SES, generation: 1 };
  const value = [{ name: "ACME_TOKEN", kind: "env" as const, value: "acme-secret-value-1" }];
  const seal = async (request: { public_key: string }) => ({ sealed: await sealCode(request.public_key, JSON.stringify(value), "session-secrets") });

  it("送るたびに違う公開鍵を使い、開けた値を返す。送れなければ 3 回まで試す", async () => {
    const receiver = createSecretReceiver(() => undefined);
    const keys: string[] = [];
    const got = receiver.receive(session);
    await receiver.exchange(async (r) => (keys.push(r.public_key), null));
    await receiver.exchange(async (r) => (keys.push(r.public_key), seal(r)));
    // 版を返さない前の API なら、版は分からない
    expect(await got).toEqual({ secrets: value, revision: null });
    expect([new Set(keys).size, receiver.due()]).toEqual([2, false]);

    const failed = receiver.receive(session).catch(() => "failed");
    for (let n = 0; n < 3; n += 1) await receiver.exchange(async () => null);
    expect([await failed, receiver.due()]).toEqual(["failed", false]);
  });

  it("動いているセッションへ後から足した組は、包んだ組の版と一緒に返す（#1440）", async () => {
    const receiver = createSecretReceiver(() => undefined);
    const got = receiver.receive(session);
    await receiver.exchange(async (r) => ({ ...(await seal(r)), revision: 2 }));
    expect(await got).toEqual({ secrets: value, revision: 2 });
  });

  it("分けて届く組は、続きを毎回違う公開鍵で求め、全部そろってから 1 つの組として返す。版は初めの回のもの（#2413）", async () => {
    const receiver = createSecretReceiver(() => undefined);
    const asked: { public_key: string; after?: string }[] = [];
    const got = receiver.receive(session);
    const page = (name: string, more: object) => async (r: { public_key: string; after?: string }) => {
      asked.push(r);
      return { sealed: await sealCode(r.public_key, JSON.stringify([{ name, kind: "env", value: "acme-secret-value-1" }]), "session-secrets"), ...more };
    };
    await receiver.exchange(page("ACME_A", { revision: 1, next_after: "sec_a" }));
    // 続きの途中で 1 回届かなくても、受け取った分を残して続きから試し直す
    await receiver.exchange(async () => null);
    await receiver.exchange(page("ACME_B", { revision: 2 }));
    expect(await got).toMatchObject({ secrets: [{ name: "ACME_A" }, { name: "ACME_B" }], revision: 1 });
    expect(asked.map(({ after }) => after)).toEqual([undefined, "sec_a"]);
    expect([new Set(asked.map((r) => r.public_key)).size, receiver.due()]).toEqual([2, false]);
  });

  it("渡さないと返ったら試し直さない。別の用途で包んだ値は開かない", async () => {
    const receiver = createSecretReceiver(() => undefined);
    const refused = receiver.receive(session).catch(() => "refused");
    await receiver.exchange(async () => ({ sealed: null }));
    expect([await refused, receiver.due()]).toEqual(["refused", false]);
    const other = receiver.receive(session).catch(() => "unreadable");
    for (let n = 0; n < 3; n += 1) await receiver.exchange(async (r) => ({ sealed: await sealCode(r.public_key, JSON.stringify(value)) }));
    expect(await other).toBe("unreadable");
  });
});
