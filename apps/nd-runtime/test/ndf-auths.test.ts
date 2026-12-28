import type { MachineAuthLogin } from "@nd-factory/contracts/machine-endpoint";
import { createOpeningKey, sealCode } from "@nd-factory/core/sealed-code";
import { describe, expect, it, vi } from "vitest";
import type { CommandResult, StreamProcess } from "../src/command.ts";
import type { DockerOperationDeps } from "../src/docker-operations/area.ts";
import { createExecStreams } from "../src/docker-operations/streams.ts";
import { runDockerOperation } from "../src/docker-operations.ts";
import { codeIn, ndfResultOf, statusesOf, urlIn } from "../src/ndf-auth-outputs.ts";
import { createNdfAuthManager, type NdfAuthDeps } from "../src/ndf-auths.ts";
import { createSessionJobs } from "../src/session-jobs.ts";
import { noOperationTargets } from "./fixtures/runtime-container.ts";
import { MACHINE_ID } from "./support.ts";
import added from "./fixtures/ndf-account-add.json" with { type: "json" };

// NDF の認証のログイン（machine-auth.md の「フロントからの認証」）。本体の中の仕事の実装をつなぎ、docker は偽の実行器で差し替える

const LOGIN = "aul_01935b4e-7c2a-7d10-8f3e-00000000e801";
const URL_ = "https://claude.example.com/oauth/authorize?code=true&state=example";
// 作り物の認証コード
const PLAIN = "example-auth-code-0123456789#example-state";
const T0 = Date.parse("2026-12-10T03:04:05.000Z");
const HOLD = `nd-auth-${LOGIN}`;

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

type Call = { args: readonly string[]; input: string | undefined };

function setup(
  answer: (command: readonly string[], input: string | undefined) => CommandResult = () => ({ code: 0, stdout: "", stderr: "" }),
  prepareLogin: NdfAuthDeps["prepareLogin"] = async () => undefined,
  holds: () => Promise<string[] | null> = async () => [],
  over: Partial<DockerOperationDeps["loginContainers"]> = {},
) {
  const calls: Call[] = [];
  const problems: string[] = [];
  const clock = { ms: T0 };
  const containers = new Set<string>();
  const streams: { args: readonly string[]; written: string[]; emit: (text: string) => void; exit: (code: number) => void }[] = [];
  const operations = {
    ...noOperationTargets,
    machineId: MACHINE_ID,
    signal: new AbortController().signal,
    streams: createExecStreams(() => Promise.reject(new Error("使わない")), new AbortController().signal),
    // session.sh の command だけを並べる（docker の前の引数は session-manager/one-off-args.ts が作る）
    loginContainers: {
      authArgs: async (command) => [...command],
      authHoldArgs: async (name, seconds) => ["run", name, "hold", String(seconds)],
      authExecArgs: (name, command) => ["exec", name, ...command],
      authHolds: holds,
      ...over,
    },
    docker: async (args, opts) => {
      const name = String(args.at(-1));
      // 相手の確かめは、打った回に数えない
      if (args[0] === "container") return containers.has(name) ? { code: 0, stdout: `${name} ${MACHINE_ID} auth-hold`, stderr: "" } : { code: 1, stdout: "", stderr: "No such container" };
      calls.push({ args, input: opts?.input });
      if (args[0] === "rm") containers.delete(name);
      const result = answer(args, opts?.input);
      if (args[0] === "run" && result.code === 0) containers.add(String(args[1]));
      return result;
    },
    stream: (args) => {
      const listeners: ((text: string) => void)[] = [];
      let exit: (code: number) => void = () => undefined;
      const written: string[] = [];
      const exited = new Promise<number>((resolve) => (exit = resolve));
      const end = (code: number): void => {
        containers.delete(HOLD);
        exit(code);
      };
      containers.add(HOLD);
      streams.push({ args, written, emit: (text) => listeners.forEach((l) => l(text)), exit: end });
      // `docker` を止めても、コンテナは残る
      return { onOutput: (l) => listeners.push(l), write: (text) => written.push(text), kill: () => exit(137), exited } satisfies StreamProcess;
    },
  } satisfies Partial<DockerOperationDeps>;
  const noRunner = () => () => Promise.reject(new Error("使わない"));
  const jobs = createSessionJobs({ runnerOf: noRunner, maskedRunnerOf: noRunner, sharedRunnerOf: noRunner, readRelayFile: async () => null, operate: async (operation) => await runDockerOperation(operations as unknown as DockerOperationDeps, operation) });
  const auths = createNdfAuthManager({
    jobs,
    deviceSides: () => [jobs],
    prepareLogin,
    authHolds: holds,
    now: () => clock.ms,
    onReport: () => undefined,
    onProblem: (reason) => problems.push(reason),
  });
  const login = (over: Partial<MachineAuthLogin> = {}): MachineAuthLogin => ({ login_id: LOGIN, kind: "claude", name: "main", state: "requested", sealed: null, ...over });
  return { auths, calls, problems, clock, containers, streams, login };
}

// 実物の NDF の ndf relay account add が返す終了コードと標準出力（見本）
const sample = (name: keyof typeof added.samples): CommandResult => ({ code: added.samples[name].exit, stdout: added.samples[name].stdout, stderr: "" });
/** 1 段目は見本の urlStep、2 段目は code（既定は成功）を返す */
const ndfSteps =
  (code: keyof typeof added.samples = "code_succeeded", url: CommandResult = sample("url_waiting")) =>
  (command: readonly string[]): CommandResult =>
    command.includes("claude-url") ? url : command.includes("claude-code") ? sample(code) : { code: 0, stdout: "{}", stderr: "" };
const urlStep = ndfSteps();

describe("Claude アカウントのログイン", () => {
  it("1 段目で URL と公開鍵を知らせ、受け取った暗号文をすぐ受け取ったと知らせてから開き、認証コードを標準入力だけで、1 段目と同じコンテナの 2 段目へ渡す", async () => {
    const at = setup(urlStep);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    // 期限（10 分）で終わる待ちのコンテナを起動し、そこへ 1 段目を打つ。待ちに進んだらコンテナを残す
    expect(at.calls.map((c) => c.args)).toEqual([
      ["run", HOLD, "hold", "600"],
      ["exec", HOLD, "login", "claude-url", "main"],
    ]);
    const waiting = at.auths.reports()[0];
    expect(waiting).toMatchObject({ login_id: LOGIN, kind: "waiting", url: URL_, user_code: null });
    const publicKey = waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "";
    at.auths.sent(at.auths.reports(), undefined);

    at.auths.accept([at.login({ state: "sent", sealed: await sealCode(publicKey, PLAIN) })]);
    await at.auths.idle();
    expect(at.auths.reports().map((r) => r.kind)).toEqual(["received", "succeeded"]);
    expect(at.calls.slice(2)).toEqual([
      { args: ["exec", HOLD, "login", "claude-code", "main"], input: `${PLAIN}\n` },
      // 待ちは使い回せないので、済んだらコンテナを消し、状態を読み直す
      { args: ["rm", "--force", HOLD], input: undefined },
      { args: ["status"], input: undefined },
    ]);
    // 平文は引数に無い
    expect(JSON.stringify(at.calls.map((c) => c.args))).not.toContain(PLAIN);
    expect(JSON.stringify(at.auths.reports())).not.toContain(PLAIN);
  });

  it("登録した後の状態を読んでから成功を知らせる。フロントは成功を見ると読み直しを止めるので、逆だと未設定のまま残る", async () => {
    let reportsAtStatus: readonly unknown[] = [];
    const at = setup((command) => {
      if (command[0] === "status") reportsAtStatus = at.auths.reports();
      return urlStep(command);
    });
    at.auths.accept([at.login()]);
    await at.auths.idle();
    const waiting = at.auths.reports()[0];
    at.auths.sent(at.auths.reports(), undefined);
    at.auths.accept([at.login({ state: "sent", sealed: await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN) })]);
    await at.auths.idle();
    expect(reportsAtStatus).toEqual([{ login_id: LOGIN, kind: "received" }]);
    expect(at.auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "succeeded" });
  });

  it.each([
    ["code_rejected", "rejected"],
    ["code_expired", "expired"],
    ["code_login_ended", "cli_failed"],
  ] as const)("2 段目が見本 %s で止まったら、%s を知らせる（フロントから始め直せる）", async (name, problem) => {
    const at = setup(ndfSteps(name));
    at.auths.accept([at.login()]);
    await at.auths.idle();
    const waiting = at.auths.reports()[0];
    at.auths.sent(at.auths.reports(), undefined);
    at.auths.accept([at.login({ state: "sent", sealed: await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", "wrong") })]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([
      { login_id: LOGIN, kind: "received" },
      { login_id: LOGIN, kind: "failed", problem },
    ]);
    // 失敗しても、待ちのコンテナを消す
    expect(at.calls.at(-1)?.args).toEqual(["rm", "--force", HOLD]);
  });

  it("待ちのコンテナが期限で消えていたら、2 段目は expired を知らせる", async () => {
    const at = setup((command) => (command.includes("claude-code") ? { code: 1, stdout: "", stderr: `Error response from daemon: No such container: ${HOLD}` } : urlStep(command)));
    at.auths.accept([at.login()]);
    await at.auths.idle();
    const waiting = at.auths.reports()[0];
    at.auths.sent(at.auths.reports(), undefined);
    at.auths.accept([at.login({ state: "sent", sealed: await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN) })]);
    await at.auths.idle();
    expect(at.auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "failed", problem: "expired" });
  });

  it("2 段目の前に待ちのコンテナが無くなっていたら、認証コードを打たずに expired を知らせる", async () => {
    const at = setup(urlStep);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    const waiting = at.auths.reports()[0];
    at.containers.clear();
    at.auths.accept([at.login({ state: "sent", sealed: await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN) })]);
    await at.auths.idle();
    expect(at.auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "failed", problem: "expired" });
    expect(at.calls.some((c) => c.args.includes("claude-code"))).toBe(false);
  });

  it("1 段目が待ちに進めなければ、待ちのコンテナを残さない。起動できなければ CLI を打たない", async () => {
    const stoppedFirst = setup(ndfSteps("code_succeeded", { code: 1, stdout: JSON.stringify({ tool: "relay", status: "stopped", summary: "登録済み: main", items: [], metrics: {}, cause: { kind: "refused", detail: "x" } }), stderr: "" }));
    stoppedFirst.auths.accept([stoppedFirst.login()]);
    await stoppedFirst.auths.idle();
    expect(stoppedFirst.calls.at(-1)?.args).toEqual(["rm", "--force", HOLD]);

    const notStarted = setup((command) => (command[0] === "run" ? { code: 125, stdout: "", stderr: "Conflict" } : urlStep(command)));
    notStarted.auths.accept([notStarted.login()]);
    await notStarted.auths.idle();
    expect(notStarted.calls.some((c) => c.args[0] === "exec")).toBe(false);
    expect(notStarted.containers.size).toBe(0);
    expect(notStarted.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_failed" }]);
  });

  it("1 段目が終了コード 3 と input_missing を返したら、items の URL で待ちに進む。終了コード 0 で URL があっても同じ", async () => {
    expect(sample("url_waiting").code).toBe(3);
    const url = JSON.parse(added.samples.url_waiting.stdout) as { status: string; cause: { kind: string }; items: { url: string }[] };
    expect([url.status, url.cause.kind, url.items[0]?.url]).toEqual(["stopped", "input_missing", URL_]);
    const ok = { code: 0, stdout: JSON.stringify({ tool: "relay", status: "ok", summary: "", items: [{ name: "main", kind: "oauth", url: URL_ }], metrics: {} }), stderr: "" };
    for (const first of [sample("url_waiting"), ok]) {
      const at = setup(ndfSteps("code_succeeded", first));
      at.auths.accept([at.login()]);
      await at.auths.idle();
      expect(at.auths.reports()).toMatchObject([{ login_id: LOGIN, kind: "waiting", url: URL_, user_code: null }]);
    }
  });

  it.each([
    ["使うセッションが動いている", { code: 1, stdout: JSON.stringify({ tool: "relay", status: "stopped", summary: "アカウント main を動いているレーンが使っている。その子を /exit で終えてから登録し直す", items: [], metrics: {}, cause: { kind: "refused", detail: "x" } }), stderr: "" }, "account_in_use"],
    ["claude が無い", { code: 3, stdout: JSON.stringify({ tool: "relay", status: "stopped", summary: "claude が PATH に無い", items: [], metrics: {}, cause: { kind: "precondition", detail: "x" } }), stderr: "" }, "cli_missing"],
    ["ほかの理由で断った", { code: 1, stdout: JSON.stringify({ tool: "relay", status: "stopped", summary: "登録済み: main", items: [], metrics: {}, cause: { kind: "refused", detail: "x" } }), stderr: "" }, "cli_failed"],
    ["JSON でない（版の違い）", { code: 3, stdout: "Open this URL:\nhttps://claude.example.com/oauth\n", stderr: "" }, "ndf_mismatch"],
    ["items に URL が無い（版の違い）", { code: 3, stdout: JSON.stringify({ tool: "relay", status: "stopped", summary: URL_, items: [{ name: "main" }], metrics: {}, cause: { kind: "input_missing", detail: "x" } }), stderr: "" }, "ndf_mismatch"],
    ["終了コードと status が食い違う", { code: 1, stdout: JSON.stringify({ tool: "relay", status: "ok", summary: "", items: [{ url: URL_ }], metrics: {} }), stderr: "" }, "ndf_mismatch"],
  ] as const)("1 段目が %s とき、待ちに進まず理由を分けて知らせる", async (_label, first, problem) => {
    const at = setup(ndfSteps("code_succeeded", first));
    at.auths.accept([at.login()]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem }]);
    if (problem === "ndf_mismatch") expect(at.problems).toContain("ndf_result_mismatch");
  });

  it("10 分を過ぎて鍵を捨てたログインと、鍵を持たないログイン（起こし直した後）は、暗号文を開かずに失敗を知らせる", async () => {
    const at = setup(urlStep);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    const waiting = at.auths.reports()[0];
    const sealed = await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN);
    at.auths.sent(at.auths.reports(), undefined);
    at.clock.ms += 10 * 60_000;
    at.auths.accept([at.login({ state: "sent", sealed })]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([
      { login_id: LOGIN, kind: "received" },
      { login_id: LOGIN, kind: "failed", problem: "cli_failed" },
    ]);
    expect(at.calls.some((c) => c.args.includes("claude-code"))).toBe(false);
    // 開けない 2 段目でも、待ちのコンテナを消す
    expect(at.calls.at(-1)?.args).toEqual(["rm", "--force", HOLD]);
  });

  it("処理中と、知らせを送る前のログインは二重に受けない", async () => {
    const at = setup(urlStep);
    at.auths.accept([at.login()]);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    at.auths.accept([at.login()]);
    await at.auths.idle();
    expect(at.calls.filter((c) => c.args.includes("claude-url"))).toHaveLength(1);
  });
});

describe("NDF の結果 JSON", () => {
  it("見本は、どれも読める形で、status と終了コードがそろう", () => {
    for (const { exit, stdout } of Object.values(added.samples)) {
      const read = ndfResultOf(stdout);
      expect(read).not.toBeNull();
      expect(read?.status === "ok").toBe(exit === 0);
    }
  });

  it("NDF の版が違っても形が同じなら読み、足りない欄があれば読まない", () => {
    const base = JSON.parse(added.samples.url_waiting.stdout) as Record<string, unknown>;
    expect(ndfResultOf(JSON.stringify({ ...base, tool: "relay", extra: { added_in: "later" } }))?.urls).toEqual([URL_]);
    for (const key of ["status", "summary", "items", "cause"]) {
      const { [key]: _dropped, ...rest } = base;
      expect(ndfResultOf(JSON.stringify(rest))).toBeNull();
    }
  });
});

describe("デバイスの形のログイン", () => {
  it("GitHub の出力から URL とコードを拾って知らせ、Enter の待ちを進め、終わったら成功を知らせる", async () => {
    const at = setup();
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    const stream = at.streams[0];
    expect(stream?.args).toEqual(["login", "github"]);
    stream?.emit("! First copy your one-time code: ABCD-1234\n");
    stream?.emit("Press Enter to open https://github.com/login/device in your browser...\n");
    await settled();
    expect(stream?.written).toEqual(["\n"]);
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null }]);
    stream?.exit(0);
    await at.auths.idle();
    expect(at.auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "succeeded" });
  });

  it("権限を足すと、足した後の状態を読んでから成功を知らせる（#781）", async () => {
    let reportsAtStatus: readonly unknown[] = [];
    const at = setup((command) => {
      if (command[0] === "status") reportsAtStatus = at.auths.reports();
      return { code: 0, stdout: JSON.stringify({ github: "ready", github_workflow_missing: false }), stderr: "" };
    });
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    at.streams[0]?.emit("ABCD-1234 https://github.com/login/device\n");
    await settled();
    at.streams[0]?.exit(0);
    await at.auths.idle();
    expect(reportsAtStatus).toMatchObject([{ kind: "waiting" }]);
    expect(at.auths.reports().at(-1)).toEqual({ login_id: LOGIN, kind: "succeeded" });
    expect(at.auths.statuses()?.find((s) => s.kind === "github")).toEqual({ kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null });
  });

  it("CLI がイメージに無ければ cli_missing を知らせる", async () => {
    const at = setup();
    at.auths.accept([at.login({ kind: "codex", name: null })]);
    await settled();
    at.streams[0]?.exit(127);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_missing" }]);
  });
});

describe("URL を出すまでの段階（#691）", () => {
  /** イメージの組み立ての段を知らせ、`release` を呼ぶまで用意が終わらない prepareLogin。`started` は段を知らせたら解ける */
  const building = () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let begin = (): void => undefined;
    const started = new Promise<void>((resolve) => (begin = resolve));
    let progress: ((p: { step: number | null; total: number | null }) => void) | undefined;
    const prepareLogin: NdfAuthDeps["prepareLogin"] = async (onImage) => {
      progress = onImage;
      onImage({ step: 0, total: 8 });
      begin();
      await gate;
    };
    return { prepareLogin, release, started, step: (step: number) => progress?.({ step, total: 8 }) };
  };

  it("受け取ったら準備を知らせ、初回の準備の段を進め、用意が済むとログインの準備に移り、コードが出たら準備の知らせを残さない", async () => {
    const image = building();
    const at = setup(undefined, image.prepareLogin);
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "preparing", phase: "image", steps: { step: 0, total: 8 } }]);
    image.step(3);
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "preparing", phase: "image", steps: { step: 3, total: 8 } }]);
    image.release();
    await settled();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "preparing", phase: "starting", steps: null }]);
    at.streams[0]?.emit("! First copy your one-time code: ABCD-1234\nOpen https://github.com/login/device\n");
    await settled();
    // 同じログインの知らせは、1 回の要求に 1 つだけ載せる
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "waiting", url: "https://github.com/login/device", user_code: "ABCD-1234", public_key: null }]);
    at.streams[0]?.exit(0);
    await at.auths.idle();
  });

  it("Claude アカウントの 1 段目も、用意の間の段を知らせ、URL が出たら置き換える", async () => {
    const image = building();
    const at = setup(urlStep, image.prepareLogin);
    at.auths.accept([at.login()]);
    // 用意の前に作るキーペアは別のスレッドで進み、settled の後に終わることがあるので、用意が始まるのを待つ
    await image.started;
    expect(at.auths.reports()).toMatchObject([{ kind: "preparing", phase: "image" }]);
    image.release();
    await at.auths.idle();
    expect(at.auths.reports()).toMatchObject([{ kind: "waiting", url: URL_ }]);
  });

  it("イメージの用意に失敗したら、CLI の失敗にまとめず image_failed を知らせる", async () => {
    const at = setup(undefined, async () => {
      throw Object.assign(new Error("image_failed"), { code: "image_failed" });
    });
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "image_failed" }]);
  });

  it("用意の途中で取り消しても、用意は止めずに続け、取り消しだけを知らせる", async () => {
    const image = building();
    let finished = false;
    const at = setup(undefined, async (...args) => {
      await image.prepareLogin(...args);
      finished = true;
    });
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    at.auths.accept([], [LOGIN]);
    await settled();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cancelled" }]);
    image.release();
    await at.auths.idle();
    expect(finished).toBe(true);
    expect(at.streams).toEqual([]);
  });
});

describe("取り消しと、認証を外す指示", () => {
  const CANCELLED = { login_id: LOGIN, kind: "failed", problem: "cancelled" };
  const commands = (at: ReturnType<typeof setup>) => at.calls.map((c) => c.args.join(" "));

  it("取り消すと、デバイスの形のログインの CLI とコンテナを止め、止め終えたことだけを知らせる", async () => {
    const at = setup();
    at.auths.accept([at.login({ kind: "codex", name: null })]);
    await settled();
    at.streams[0]?.emit("https://auth.example.com/device\nABCD-12345\n");
    await settled();
    at.auths.accept([], [LOGIN]);
    at.auths.accept([], [LOGIN]);
    // 偽の CLI は、止められたときだけ終わる
    await at.auths.idle();
    expect(commands(at)).toEqual([`rm --force nd-auth-${LOGIN}`, "status"]);
    expect(at.auths.reports()).toEqual([CANCELLED]);
  });

  it("取り消しが届く前に相手の画面で許可して済んでいたら、認証を外す", async () => {
    const at = setup();
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    at.streams[0]?.emit("ABCD-1234 https://github.com/login/device\n");
    await settled();
    at.streams[0]?.exit(0);
    await at.auths.idle();
    at.auths.accept([], [LOGIN]);
    await at.auths.idle();
    expect(commands(at)).toContain("logout github");
    expect(commands(at).at(-1)).toBe("status");
    expect(at.auths.reports()).toEqual([CANCELLED]);
  });

  it("行き違いで済んだ認証を外せなければ、止め終えたと知らせず、次に受け取ったときにやり直す", async () => {
    let code = 1;
    const at = setup((command) => ({ code: command[0] === "logout" ? code : 0, stdout: "{}", stderr: "" }));
    at.auths.accept([at.login({ kind: "codex", name: null })]);
    await settled();
    at.streams[0]?.emit("https://auth.example.com/device\nABCD-12345\n");
    await settled();
    at.streams[0]?.exit(0);
    await at.auths.idle();
    at.auths.accept([], [LOGIN]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([]);
    expect(at.problems).toEqual(["ndf_auth_cancel_failed"]);
    code = 0;
    at.auths.accept([], [LOGIN]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([CANCELLED]);
  });

  it("CLI を起動する前に取り消したログインは、起動しない", async () => {
    const at = setup();
    at.auths.accept([at.login({ kind: "kiro", name: null })]);
    at.auths.accept([], [LOGIN]);
    await at.auths.idle();
    expect(at.streams).toHaveLength(0);
    expect(at.auths.reports()).toEqual([CANCELLED]);
  });

  it("イメージの用意が終わらない間に取り消すと、用意を待たずに止め終えたと知らせ、CLI を起動しない", async () => {
    // ログインのためのイメージの用意が返らない（状態の読み直しの用意は返る）
    let asked = 0;
    const at = setup(undefined, async () => ((asked += 1) === 1 ? await new Promise<never>(() => undefined) : undefined));
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    at.auths.accept([], [LOGIN]);
    await at.auths.idle();
    expect(at.streams).toHaveLength(0);
    expect(at.auths.reports()).toEqual([CANCELLED]);
  });

  it("Claude アカウントを取り消すと鍵を捨て、後から届いた認証コードを使わない。登録済みのアカウントは外さない", async () => {
    const at = setup(urlStep);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    const waiting = at.auths.reports()[0];
    const sealed = await sealCode(waiting?.kind === "waiting" ? (waiting.public_key ?? "") : "", PLAIN);
    at.auths.accept([], [LOGIN]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([CANCELLED]);
    // 待ちのコンテナを消す
    expect(commands(at)).toContain(`rm --force ${HOLD}`);
    at.auths.sent(at.auths.reports(), undefined);
    at.auths.accept([at.login({ state: "sent", sealed })]);
    await at.auths.idle();
    expect(commands(at).filter((c) => c.startsWith("login claude-code") || c.startsWith("logout"))).toEqual([]);
  });

  it("認証を外すと、消した後の状態を読んでから成功を知らせる", async () => {
    let github = "ready";
    const at = setup((command) => {
      if (command[0] === "logout") github = "unset";
      return { code: 0, stdout: JSON.stringify({ github }), stderr: "" };
    });
    // 前の状態を読んでいる途中に外しても、古い状態を送らない
    at.auths.refresh();
    at.auths.accept([at.login({ kind: "github", name: null, removal: true })]);
    await at.auths.idle();
    expect(at.auths.statuses()?.find((s) => s.kind === "github")?.state).toBe("unset");
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "succeeded" }]);
    expect(at.streams).toHaveLength(0);
  });

  it.each([
    [16, "account_in_use"],
    [1, "cli_failed"],
  ])("外す手順が %i で終わったら、%s を知らせる", async (code, problem) => {
    const at = setup((command) => ({ code: command[0] === "logout" ? code : 0, stdout: "{}", stderr: "" }));
    at.auths.accept([at.login({ removal: true })]);
    await at.auths.idle();
    expect(commands(at)).toEqual(["logout claude main"]);
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem }]);
  });
});

describe("nd ランタイムを起こし直した後", () => {
  it("最初の読み直しで、前の nd ランタイムが残した待ちのコンテナを消す。進めているログインの分と、2 回目からは消さない", async () => {
    const OLD = "nd-auth-aul_01935b4e-7c2a-7d10-8f3e-00000000e800";
    const at = setup(urlStep, undefined, async () => [OLD, HOLD]);
    at.containers.add(OLD);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    at.auths.refresh();
    await at.auths.idle();
    const removed = at.calls.filter((c) => c.args[0] === "rm").map((c) => c.args[2]);
    expect(removed).toEqual([OLD]);
    at.clock.ms += 20 * 60_000;
    at.auths.refresh();
    await at.auths.idle();
    expect(at.calls.filter((c) => c.args[0] === "rm")).toHaveLength(1);
  });

  it("Docker を読めなければ、次の回に消し直す", async () => {
    let listed: string[] | null = null;
    const at = setup(undefined, undefined, async () => listed);
    at.containers.add(HOLD);
    at.auths.refresh();
    await at.auths.idle();
    listed = [HOLD];
    at.clock.ms += 20 * 60_000;
    at.auths.refresh();
    await at.auths.idle();
    expect(at.calls.filter((c) => c.args[0] === "rm").map((c) => c.args[2])).toEqual([HOLD]);
  });
});

// 現状固定。createNdfAuthManager を分ける前の振る舞いを、ほかのテストが通らない経路で記録する
describe("ログインの失敗・期限・状態の読み直し", () => {
  const missingDocker = () => {
    throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
  };

  it.each([
    ["受け付けたばかりでないデバイスの形", { kind: "github", name: null, state: "sent" }],
    ["名前の無い Claude アカウント", { name: null }],
  ] as const)("%s のログインは、何も打たずに cli_failed を知らせる", async (_label, over) => {
    const at = setup();
    at.auths.accept([at.login(over)]);
    await at.auths.idle();
    expect(at.calls).toEqual([]);
    expect(at.streams).toEqual([]);
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_failed" }]);
  });

  it("Docker が無ければ cli_missing を知らせる", async () => {
    const at = setup(missingDocker);
    at.auths.accept([at.login({ removal: true })]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_missing" }]);
    expect(at.problems).toEqual([]);
  });

  it("用意が思わぬ理由で投げたら cli_failed と、調べるための理由を残す。引数を作れなくても同じ", async () => {
    const thrown = setup(undefined, async () => {
      throw new Error("broken");
    });
    thrown.auths.accept([thrown.login({ kind: "github", name: null })]);
    await thrown.auths.idle();
    expect(thrown.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_failed" }]);
    expect(thrown.problems).toEqual(["ndf_auth_error"]);

    const unbuilt = setup(undefined, undefined, undefined, { authArgs: async () => null });
    unbuilt.auths.accept([unbuilt.login({ kind: "github", name: null })]);
    await unbuilt.auths.idle();
    expect(unbuilt.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_failed" }]);
    expect(unbuilt.problems).toEqual(["ndf_auth_error"]);
  });

  it("分けられない理由で NDF が止まったら、その種類を残す", async () => {
    const at = setup(ndfSteps("code_succeeded", { code: 1, stdout: JSON.stringify({ status: "stopped", summary: "ほか", items: [], cause: { kind: "refused" } }), stderr: "" }));
    at.auths.accept([at.login()]);
    await at.auths.idle();
    expect(at.problems).toEqual(["ndf_stopped_refused"]);
  });

  it("開けない暗号文は、2 段目を打たずに rejected を知らせる", async () => {
    const at = setup(urlStep);
    at.auths.accept([at.login()]);
    await at.auths.idle();
    at.auths.sent(at.auths.reports(), undefined);
    at.auths.accept([at.login({ state: "sent", sealed: await sealCode((await createOpeningKey()).publicKey, PLAIN) })]);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([
      { login_id: LOGIN, kind: "received" },
      { login_id: LOGIN, kind: "failed", problem: "rejected" },
    ]);
    expect(at.calls.some((c) => c.args.includes("claude-code"))).toBe(false);
  });

  it("URL とコードを出さずに終わったデバイスの形のログインは、成功で終わっても cli_failed を知らせる", async () => {
    const at = setup();
    at.auths.accept([at.login({ kind: "github", name: null })]);
    await settled();
    at.streams[0]?.exit(0);
    await at.auths.idle();
    expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "cli_failed" }]);
  });

  it("準備の間は 20 秒ごとに同じ段階を送り直し、10 分で終わらないデバイスの形のログインは、止めて expired を知らせる", async () => {
    vi.useFakeTimers();
    try {
      let release = (): void => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const at = setup(undefined, async () => await gate);
      at.auths.accept([at.login({ kind: "github", name: null })]);
      const first = at.auths.reports()[0];
      await vi.advanceTimersByTimeAsync(20_000);
      expect(at.auths.reports()).toEqual([first]);
      expect(at.auths.reports()[0]).not.toBe(first);
      release();
      await vi.advanceTimersByTimeAsync(0);
      expect(at.streams).toHaveLength(1);
      // CLI を起動したら送り直さない
      const starting = at.auths.reports()[0];
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(at.auths.reports()[0]).toBe(starting);
      await vi.advanceTimersByTimeAsync(1);
      await at.auths.idle();
      expect(at.calls.map((c) => c.args)).toEqual([["rm", "--force", HOLD]]);
      expect(at.auths.reports()).toEqual([{ login_id: LOGIN, kind: "failed", problem: "expired" }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("進めている間と、認証コードを待つ 10 分の間だけ busy になる", async () => {
    const at = setup(urlStep);
    expect(at.auths.busy()).toBe(false);
    at.auths.accept([at.login()]);
    expect(at.auths.busy()).toBe(true);
    await at.auths.idle();
    expect(at.auths.busy()).toBe(true);
    at.clock.ms += 10 * 60_000;
    expect(at.auths.busy()).toBe(false);
  });

  it("状態は 10 分ごとに読み直し、送った状態だけを消す", async () => {
    const at = setup(() => ({ code: 0, stdout: "{}", stderr: "" }));
    at.auths.refresh();
    await at.auths.idle();
    const old = at.auths.statuses();
    expect(old).toHaveLength(3);
    at.clock.ms += 10 * 60_000 - 1;
    at.auths.refresh();
    await at.auths.idle();
    expect(at.calls).toHaveLength(1);
    at.clock.ms += 1;
    at.auths.refresh();
    await at.auths.idle();
    expect(at.calls).toHaveLength(2);
    // 送っている間に読み直した新しい状態は残す
    at.auths.sent([], old);
    expect(at.auths.statuses()).toHaveLength(3);
    at.auths.sent([], at.auths.statuses());
    expect(at.auths.statuses()).toBeUndefined();
  });

  it("状態を読めなければ、前の状態を変えない。投げたときだけ理由を残す", async () => {
    const at = setup(() => ({ code: 1, stdout: "{}", stderr: "" }));
    at.auths.refresh();
    await at.auths.idle();
    expect([at.auths.statuses(), at.problems]).toEqual([undefined, []]);
    const noImage = setup(undefined, undefined, undefined, { authArgs: async () => null });
    noImage.auths.refresh();
    await noImage.auths.idle();
    expect([noImage.calls, noImage.problems]).toEqual([[], []]);
    const thrown = setup(missingDocker);
    thrown.auths.refresh();
    await thrown.auths.idle();
    expect([thrown.auths.statuses(), thrown.problems]).toEqual([undefined, ["ndf_auth_status_unreadable"]]);
  });
});

describe("出力の読み取り", () => {
  it("URL とデバイスのコードを拾い、色の制御文字を落とす", () => {
    expect(urlIn("\u001b[1mhttps://github.com/login/device\u001b[0m")).toBe("https://github.com/login/device");
    expect(urlIn("no url")).toBeNull();
    expect(codeIn("code: WXYZ-9876")).toBe("WXYZ-9876");
  });

  it("Claude アカウントは ndf relay account list の行を、同じ順と同じ項目で残し、状態の文言を符号にする（#1238）", () => {
    const stdout = JSON.stringify({
      github: "ready",
      codex: "unset",
      kiro: "relogin",
      accounts: [
        {
          name: "main",
          kind: "oauth",
          email: "ops@example.com",
          org_name: "acme",
          state: "使える",
          percent: 83.4,
          five_hour: 65,
          seven_day: 83.4,
          five_hour_resets_at: "2026-12-14T12:00:00.000+00:00",
          seven_day_resets_at: "2026-12-18T17:00:00.450379+00:00",
          pinned: true,
          fetched_at: "2026-12-14T10:00:00.123456+00:00",
          error: null,
        },
        { name: "sub", kind: "oauth", email: "ops@example.com", org_name: null, state: "使用率を取れなかった（timeout）", percent: null, five_hour: null, seven_day: null, pinned: false, fetched_at: null, error: "timeout" },
        { name: "old", kind: "oauth", state: "再登録が要る", pinned: false },
        { name: "key", kind: "api_key", state: "使える" },
        { name: "Bad Name", kind: "oauth", state: "使える" },
      ],
    });
    const statuses = statusesOf(stdout);
    const none = { email: null, org_name: null, percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, pinned: false, fetched_at: null, error: null };
    expect(statuses).toEqual([
      { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
      { kind: "codex", name: null, state: "unset", usage_percent: null, resets_at: null },
      { kind: "kiro", name: null, state: "relogin", usage_percent: null, resets_at: null },
      {
        kind: "claude",
        name: "main",
        state: "ready",
        usage_percent: 83,
        resets_at: "2026-12-18T17:00:00.450Z",
        account: {
          kind: "oauth",
          email: "ops@example.com",
          org_name: "acme",
          state: "usable",
          percent: 83,
          five_hour: 65,
          seven_day: 83,
          five_hour_resets_at: "2026-12-14T12:00:00.000Z",
          seven_day_resets_at: "2026-12-18T17:00:00.450Z",
          pinned: true,
          fetched_at: "2026-12-14T10:00:00.123Z",
          error: null,
        },
      },
      { kind: "claude", name: "sub", state: "ready", usage_percent: null, resets_at: null, account: { ...none, kind: "oauth", email: "ops@example.com", state: "unreadable", error: "timeout" } },
      { kind: "claude", name: "old", state: "relogin", usage_percent: null, resets_at: null, account: { ...none, kind: "oauth", state: "relogin" } },
      { kind: "claude", name: "key", state: "ready", usage_percent: null, resets_at: null, account: { ...none, kind: "api_key", state: "usable" } },
    ]);
    expect(statusesOf("not json")).toEqual([]);
  });

  it("workflow の権限が無いと分かったときだけ、GitHub の状態に印を付ける（#781）", () => {
    const marked = (missing: unknown) => statusesOf(JSON.stringify({ github: "ready", codex: "ready", github_workflow_missing: missing })).filter((s) => s.workflow_missing === true).map((s) => s.kind);
    expect(marked(true)).toEqual(["github"]);
    expect(marked(false)).toEqual([]);
    expect(marked(undefined)).toEqual([]);
  });
});
