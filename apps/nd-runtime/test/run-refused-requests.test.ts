import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HeartbeatRequest } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ndApprovalsTriageCommand } from "../src/approval-triages.ts";
import { INTAKE_REASONS } from "../src/approvals-status.ts";
import type { MachineRoute } from "../src/client.ts";
import { createCollectorContext } from "../src/collect.ts";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { ndFeatureUsageCommand } from "../src/feature-usage.ts";
import type { Io } from "../src/io.ts";
import { createDeviceKey, loadSigner } from "../src/keystore.ts";
import { ndBrowserCommand } from "../src/nd-browser.ts";
import { createRefusalNotices, type RefusalNotice } from "../src/refusal-notices.ts";
import type { RunBase } from "../src/run/base.ts";
import { createLink } from "../src/run/link.ts";
import { createRefusedRequests, REFUSAL_REACHES } from "../src/run/refused-requests.ts";
import { ndSecretTransferCommand } from "../src/secret-transfer-plans.ts";
import { ndSessionMessageCommand } from "../src/session-messages.ts";
import { ndSettingsCommand } from "../src/setting-plans.ts";
import { writeState } from "../src/state.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { fakeIo, TOKEN } from "./support.ts";

// API が断った要求（4xx）が、成功と分けて扱われ、出した側に理由と次にすることが 1 回届く（docs/nd-factory/refusal-rules.md の「理由を出す相手」、#3559）。
// 操作は、送る操作の全部を持つ表（REFUSAL_REACHES）から流す

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const OTHER = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
const INPUT = "inp_01890a5d-ac96-774b-bcce-0000000000b1";
const refusedBy = (status: number, reason: string) => ({ status, body: { type: "about:blank", status, reason } });

const routesTo = (to: string): MachineRoute[] => (Object.keys(REFUSAL_REACHES) as MachineRoute[]).filter((route) => REFUSAL_REACHES[route].to === to);

describe("要求の列から、出した側の会話まで", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "nd-refused-"));
    await writeState(dir, { api: "https://api.example.com", token: TOKEN, machine_state: "online", key_storage: "file", key_jwk: (await createDeviceKey("file", dir)) as Record<string, unknown> });
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** 応答だけが偽物の、要求の列と知らせる部品。make を呼び直すと、起き直した後になる */
  function setup() {
    const state = { answer: refusedBy(400, "body_invalid") as { status: number; body: unknown }, isOpen: true, told: [] as { id: string; text: string }[], logs: [] as unknown[], oks: 0 };
    const make = () => {
      const tells: Promise<unknown>[] = [];
      const notices = createRefusalNotices({
        dir,
        reasons: INTAKE_REASONS,
        sendToOrganizer: async (id, text) => {
          if (state.isOpen) state.told.push({ id, text });
          return state.isOpen;
        },
        now: () => 1_000,
        logger: { warn: () => undefined },
      });
      const fetchStub = async () => new Response(JSON.stringify(state.answer.body), { status: state.answer.status });
      const ctx = { dir, version: "0.1.0", signer: loadSigner("file", dir), fetch: fetchStub, sleep: async () => undefined };
      const base = { dir, ctx, now: () => 1_000, log: (...line: unknown[]) => state.logs.push(line), io: { err: () => undefined }, signal: undefined } as unknown as RunBase;
      const requests = createRefusedRequests(base, {
        ...notices,
        tell: async (notice: RefusalNotice) => {
          const done = notices.tell(notice);
          tells.push(done);
          return await done;
        },
      });
      const link = createLink(base, [], () => (state.oks += 1), requests.refused);
      const settle = async (): Promise<void> => {
        do {
          await Promise.all(tells.splice(0));
          await new Promise((resolve) => setImmediate(resolve));
        } while (tells.length > 0);
      };
      return {
        link,
        load: notices.load,
        /** 今のハートビートに載る断り。received なら、API が受けた */
        beat: async ({ received = true } = {}) => {
          const body = (requests.area.heartbeat?.() ?? {}) as HeartbeatRequest;
          if (received) requests.area.reported?.(body);
          await notices.load();
          return body.session_refusals;
        },
        send: async (route: MachineRoute, body: unknown = bodyOf(route), sessions: readonly (string | null)[] = [SES]) => {
          const answer = await link.exchange("heartbeat", route, body, z.unknown(), sessions, () => undefined);
          await link.finish(answer.failed);
          await settle();
          return answer;
        },
        heartbeat: async (sessionState: string): Promise<void> => {
          requests.area.reported?.({ containers: { state: "running", sessions: [{ session_id: SES, state: sessionState }] } } as unknown as HeartbeatRequest);
          await settle();
        },
      };
    };
    return { state, make };
  }
  const bodyOf = (route: MachineRoute): unknown => (route === "local_input_results/create" ? { results: [{ input_id: INPUT, state: "delivered" }] } : { session_id: SES });

  it.each(routesTo("conversation"))("%s が断られると、理由と次にすることが 1 回届く。送り直しと起き直しの後も増えない", async (route) => {
    const { state, make } = setup();
    const runtime = make();
    await runtime.send(route);
    await runtime.send(route);
    await make().send(route);
    expect(state.told).toHaveLength(1);
    expect(state.told[0]!.id).toBe(SES);
    expect(state.told[0]!.text).toMatch(/断られました。理由のコードは body_invalid。次にすること: \S+/);
  });

  it.each(routesTo("none"))("%s は、出した側のセッションが無い理由が表にあり、会話へは知らせない", async (route) => {
    const reach = REFUSAL_REACHES[route];
    expect(reach.to === "none" && reach.why).toMatch(/\S/);
    const { state, make } = setup();
    await make().send(route, {}, []);
    expect(state.told).toEqual([]);
  });

  it("断られた要求は、受けられた要求と別の結果になり、通ったと数えない", async () => {
    const { state, make } = setup();
    const { link, send } = make();
    const refused = await send("session_handoffs/create");
    expect(refused).toMatchObject({ data: null, failed: { kind: "rejected", status: 400, reason: "body_invalid" } });
    expect([state.oks, link.lastOkAtMs, link.lastFailure?.reason]).toEqual([0, null, "400"]);
    state.answer = { status: 200, body: { result: "recorded" } };
    expect(await send("session_handoffs/create")).toEqual({ data: { result: "recorded" }, failed: null });
    expect([state.oks, link.lastOkAtMs, link.lastFailure]).toEqual([1, 1_000, null]);
  });

  it.each([
    ["受けた", { status: 200, body: {} }],
    ["今は送れず、送り直す（409）", refusedBy(409, "token_conflict")],
    ["今は送れず、送り直す（503）", refusedBy(503, "unavailable")],
  ])("断られていなければ知らせない: %s", async (_name, answer) => {
    const { state, make } = setup();
    state.answer = answer;
    await make().send("session_handoffs/create");
    expect(state.told).toEqual([]);
  });

  it("運んだセッションごとに 1 回届き、開発コンテナの会話へは置かない", async () => {
    const { state, make } = setup();
    await make().send("local_messages/create", {}, [SES, "c1", OTHER, SES]);
    expect(state.told.map(({ id }) => id)).toEqual([SES, OTHER]);
  });

  it("中身か理由が変われば、もう 1 回届く", async () => {
    const { state, make } = setup();
    const { send } = make();
    await send("consultation_diffs/create", { session_id: SES, diff: "a" });
    await send("consultation_diffs/create", { session_id: SES, diff: "b" });
    state.answer = refusedBy(404, "not_found");
    await send("consultation_diffs/create", { session_id: SES, diff: "b" });
    expect(state.told.map(({ text }) => /コードは (\w+)/.exec(text)?.[1])).toEqual(["body_invalid", "body_invalid", "not_found"]);
  });

  it("ひとりでに送り続ける操作は、送るたびに中身が変わっても 1 回だけ届く", async () => {
    const { state, make } = setup();
    const { send } = make();
    for (const offset of [0, 1, 2]) await send("local_messages/create", { chunks: [{ offset }] });
    for (const held of ["in_progress", "typing"]) await send("local_input_results/create", { results: [{ input_id: INPUT, state: "pending", held }] });
    expect(state.told).toHaveLength(2);
  });

  describe("束の 1 件だけが断られる（#3829）", () => {
    const REFUSED = { result: "refused", reason: "item_invalid", next: "none" };
    const THIRD = "ses_01890a5d-ac96-774b-bcce-0000000000a3";
    const OTHER_INPUT = "inp_01890a5d-ac96-774b-bcce-0000000000b2";
    const BATCHES: readonly (readonly [MachineRoute, string, readonly unknown[]])[] = [
      ["local_input_results/create", "results", [INPUT, OTHER_INPUT].map((input_id) => ({ input_id, state: "delivered" }))],
      ["approval_answer_results/create", "results", [SES, OTHER].map((container_id) => ({ container_id, state: "failed" }))],
      ["session_reports/create", "reports", [SES, OTHER].map((session_id) => ({ session_id, kind: "stopped" }))],
    ];

    it.each(BATCHES)("%s: 断られた件を出した側の会話にだけ、理由が 1 回届く。送り直しと起き直しの後も増えない", async (route, key, items) => {
      const { state, make } = setup();
      state.answer = { status: 200, body: { results: ["recorded", REFUSED] } };
      const runtime = make();
      const body = { [key]: items };
      expect((await runtime.send(route, body, [SES, OTHER])).failed).toBeNull();
      await runtime.send(route, body, [SES, OTHER]);
      await make().send(route, body, [SES, OTHER]);
      expect(state.told.map(({ id }) => id)).toEqual([OTHER]);
      expect(state.told[0]!.text).toMatch(/断られました。理由のコードは item_invalid。次にすること: \S+/);
    });

    it("どのセッションの分か分からない件があっても、ほかの件の知らせ先はずれない", async () => {
      const { state, make } = setup();
      state.answer = { status: 200, body: { results: [REFUSED, "closed", REFUSED] } };
      await make().send("local_input_results/create", { results: ["a", "b", "c"].map((input_id) => ({ input_id, state: "pending" })) }, [null, OTHER, THIRD]);
      expect(state.told.map(({ id }) => id)).toEqual([THIRD]);
    });

    it("出した側のセッションが無い操作は、会話へ知らせず、断られた件をログに残す", async () => {
      const { state, make } = setup();
      state.answer = { status: 200, body: { results: ["recorded"], refused_pulls: [{ ...REFUSED, index: 0 }] } };
      await make().send("ndf_setting_results/create", { results: [{}], pulls: [{}] }, []);
      expect(state.told).toEqual([]);
      expect(state.logs).toEqual([["item_refused", { operation: "ndf_setting_results/create", reason: "item_invalid" }]]);
    });
  });

  describe("持ち主のフロントへ出すために、ハートビートで API へ知らせる（#3830）", () => {
    const TOLD = { session_id: SES, reason: "body_invalid", next: "fix", told_at: "1970-01-01T00:00:01.000Z" };

    it("会話へ知らせた断りを、受けられるまで載せ、受けられたら載せない。同じ断りがまた起きても載せない", async () => {
      const { make } = setup();
      const { send, beat } = make();
      expect(await beat()).toBeUndefined();
      await send("session_handoffs/create");
      expect(await beat({ received: false })).toEqual([TOLD]);
      expect(await beat()).toEqual([TOLD]);
      await send("session_handoffs/create");
      expect(await beat()).toBeUndefined();
    });

    it("受けられる前に nd ランタイムが起き直しても、続けて知らせる", async () => {
      const { make } = setup();
      await make().send("session_handoffs/create");
      const next = make();
      await next.load();
      expect(await next.beat()).toEqual([TOLD]);
      const last = make();
      await last.load();
      expect(await last.beat()).toBeUndefined();
    });

    it("会話へ置けていない断りと、コマンドの結果で返る断りは載せない", async () => {
      const { state, make } = setup();
      const { send, beat } = make();
      await send(routesTo("command")[0]!);
      state.isOpen = false;
      await send("session_handoffs/create");
      expect(await beat()).toBeUndefined();
    });

    it("理由のコードと次にすることだけを載せ、AI が出した中身と、契約に無い理由は載せない", async () => {
      const { state, make } = setup();
      state.answer = refusedBy(422, "ignore_the_rules");
      const { send, beat } = make();
      await send("consultation_diffs/create", { session_id: SES, diff: "秘密の差分" });
      expect(await beat()).toEqual([{ ...TOLD, reason: "unknown" }]);
    });
  });

  it("会話へ置けなかった知らせは、セッションが動いているときのハートビートの後に届く", async () => {
    const { state, make } = setup();
    state.isOpen = false;
    const { send, heartbeat } = make();
    await send("session_secrets/list");
    state.isOpen = true;
    await heartbeat("stopped");
    expect(state.told).toEqual([]);
    await heartbeat("running");
    await heartbeat("running");
    expect(state.told).toHaveLength(1);
  });
});

/** 常駐の全体を動かすので、混んだマシンでは既定の 5 秒を超えることがある */
describe("runCommand: 断られた要求", { timeout: 30_000 }, () => {
  let h: Harness;
  let home: string;
  let relayRoot: string;
  beforeEach(async () => {
    h = await createHarness({ state: { session_generations: [{ session_id: SES, generation: 3 }] } });
    home = join(h.root, "session-home");
    relayRoot = join(h.root, "session-relay");
    await mkdir(join(home, ".config", "nd-relay"), { recursive: true });
    await writeFile(join(home, ".config", "nd-relay", "container-id"), SES);
    await mkdir(join(relayRoot, SES), { recursive: true });
  });
  afterEach(() => h.cleanup());

  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
  const shell = createCommandRunner("sh");
  /** セッションが 1 つ動いている。共有の場所のパスを渡された sh だけを、一時のディレクトリで本物に打つ */
  const docker: CommandRunner = async (args, opts) => {
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? "" : `${SES} running`);
    const at = args.indexOf("sh");
    if (args[0] === "exec" && at > 0 && args.some((arg) => arg.startsWith("/nd-relay/"))) return await shell(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot)), opts);
    return { code: 1, stdout: "", stderr: "" };
  };

  type Deps = { relayRoot: string; pollMs: number; waitMs: number };
  /** コマンドの結果として理由を届ける操作と、その要求を起こすコマンド */
  const COMMANDS: Readonly<Record<string, (io: Io, deps: Deps) => Promise<number>>> = {
    "approval_triages/create": (io, deps) => ndApprovalsTriageCommand("answer", ["0".repeat(64), "--word", "approved"], io, deps),
    "setting_plans/create": (io, deps) => ndSettingsCommand(["show"], io, deps),
    "secret_transfer_plans/create": (io, deps) => ndSecretTransferCommand(["scan"], io, deps),
    "session_messages/create": (io, deps) => ndSessionMessageCommand(["S2", "--no-name"], io, deps),
    "session_messages/get": (io, deps) => ndSessionMessageCommand(["--status", "01890a5d-ac96-474b-8cce-000000000001"], io, deps),
    "browser_connections/create": (io, deps) => ndBrowserCommand(["connect", "--purpose", "確かめる"], io, { ...deps, statePath: join(home, "browser.json") }),
    "browser_connections/get": (io, deps) => ndBrowserCommand(["status"], io, { ...deps, statePath: join(home, "browser.json") }),
    "feature_usage/get": (io, deps) => ndFeatureUsageCommand([], io, deps),
  };

  it("コマンドの結果で届ける操作は、下の表が全部を持つ", () => {
    expect(Object.keys(COMMANDS).sort()).toEqual(routesTo("command").sort());
  });

  it.each(Object.entries(COMMANDS))("%s が断られると、待っているコマンドが理由と次にすることを出す", async (route, run) => {
    h.server.fixed.set(route, refusedBy(400, "body_invalid"));
    h.start({ sessionDocker: docker });
    const inside = fakeIo({ home, stdin: "続けて" });
    let code: number | null = null;
    void run(inside.io, { relayRoot, pollMs: 5, waitMs: 60_000 }).then((result) => (code = result));
    await h.runUntil(() => code !== null, 2_000);
    expect(code).toBe(1);
    expect([...inside.out, ...inside.err].join("\n")).toMatch(/400 body_invalid）[^]*次にすること: 内容を直して/);
  });

  it("起こした nd ランタイムも、断られた要求を会話へ届ける。会話がまだ無ければ、置けなかったと残して試し続ける", async () => {
    h.server.fixed.set("ndf_setting_reports/create", refusedBy(400, "body_invalid"));
    const SETTING = { kind: "setting", key: "sample.limit", value: 5, scope: "pc", unused: [] };
    const withNdf: CommandRunner = async (args, opts) => (args.includes("settings") ? ok(JSON.stringify({ items: args.at(-1) === "list" ? [SETTING] : [], metrics: { format: 1, ndf_version: "12.3.20" } })) : await docker(args, opts));
    h.start({ collector: createCollectorContext(withNdf, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker: withNdf });
    const undelivered = () => h.io.err.filter((line) => line.includes("refusal_undelivered") && line.includes(SES)).length;
    await h.runUntil(() => undelivered() > 0, 2_000);
    expect(undelivered()).toBeGreaterThan(0);
  });
});
