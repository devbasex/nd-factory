import { readSetupResult, SETUP_TEXTS, type SetupResult, setupScript } from "@nd-factory/contracts/cloud-setup";
import { type CloudSetupOrder, type CloudSetupReport, cloudSetupReportRequest } from "@nd-factory/contracts/machine-endpoint";
import { CLOUD_SETUP_LOGIN_SECONDS, CLOUD_SETUP_TARGETS_MAX, CLOUD_SETUP_PERMISSIONS_MAX, CLOUD_SETUP_TTL_SECONDS, type CloudSetupStep, cloudSetupFailure, cloudSetupPermission, cloudSetupStep } from "@nd-factory/contracts/rows/local/cloud-setups";
import type { z } from "zod";
import { createSetupContainer, type SetupContainer, type SetupContainerDeps } from "./cloud-setup-container.ts";
import { loginOf, type SetupLogin, type Shown, type StartOrder } from "./cloud-setup-login.ts";
import type { CommandResult } from "./command.ts";
import { createLoginKey, createPendingReports, type LoginKey, untilAborted, waitForImage } from "./login-parts.ts";
import { cloudSetupIdOf, type SessionManager } from "./session-containers.ts";

// クラウドの自動設定を、サーバーの指示で、準備ごとに専用の一時のコンテナで行う（docs/nd-factory/detail/secrets.md の「自動設定の準備のコンテナ」）。
// 1 つの準備は、コンテナと CLI の用意 → ログイン → 対象 → 調べる → 人の確かめ → 作る、の 1 本の流れ（carryOut）で、人の操作は指示として届くのを待つ。
// どう終わっても、ログインを外してコンテナを消してから、終わりを知らせる。クラウドへ書き込める認証は、コンテナのメモリだけにある。
// 貼り付けたコードと CLI の出力は、引数・ファイル・ログ・知らせに書かない。ログには理由のコードだけを残す

type Failure = z.infer<typeof cloudSetupFailure>;
type OrderOf<K extends CloudSetupOrder["kind"]> = Extract<CloudSetupOrder, { kind: K }>;

/** 人に知らせる失敗 */
class SetupFailure extends Error {
  readonly problem: Failure;
  /** 権限が足りないときの、足りない権限の名前 */
  readonly missing: readonly string[];
  constructor(problem: Failure, missing: readonly string[] = []) {
    super(problem);
    this.problem = problem;
    this.missing = missing;
  }
}
/** 取り消し・期限・トグルの Off・サーバーが断ったことで止めた。失敗とは知らせない */
class Stopped extends Error {}
const stopped = (): Error => new Stopped();

/** 1 回だけ待つもの。人の操作を待つときは、2 回目からの同じ指示は渡し直しなので読み飛ばす */
type Once<T> = { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: Error) => void };
function once<T>(): Once<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((done, failed) => {
    resolve = done;
    reject = failed;
  });
  return { promise, resolve, reject };
}

/** 進めている準備 */
type Setup = {
  readonly order: StartOrder;
  readonly abort: AbortController;
  readonly code: Once<OrderOf<"code">>;
  readonly check: Once<OrderOf<"check">>;
  readonly apply: Once<OrderOf<"apply">>;
  done: Promise<void>;
};

export type CloudSetupDeps = Omit<SetupContainerDeps, "containers"> & {
  readonly containers: Pick<SessionManager, "prepareLogin" | "cloudSetupArgs" | "cloudSetups">;
  /** フィーチャートグル cloud_setup が On か */
  readonly isOn: () => boolean;
  readonly now: () => number;
  /** 送る知らせができた */
  readonly onReport: () => void;
};

export type CloudSetupManager = {
  /** 受け取った指示を裏で進める。もう進めている指示は読み飛ばす。トグルが Off なら何も始めない */
  accept(orders: readonly CloudSetupOrder[]): void;
  /** まだ送っていない知らせ。先頭から 1 件ずつ送る */
  reports(): readonly CloudSetupReport[];
  /** 送り終えた。サーバーが断ったら、もう要らない準備なので止めて片付ける */
  sent(report: CloudSetupReport, isRefused: boolean): void;
  /** 前の nd ランタイムが残した準備と、消せなかったコンテナを片付ける。トグルが Off になっていれば、進めている準備も止める */
  refresh(): void;
  busy(): boolean;
  /** 進めている準備をすべて止める */
  close(): void;
  idle(): Promise<void>;
};

/** 出力の末尾だけを見る長さ */
const OUTPUT_TAIL_CHARS = 16_000;
/** setTimeout と docker の待ちに渡す、残りの長さ。過ぎていれば 0 */
const leftOf = (until: number, now: number): number => Math.max(0, until - now);

// スクリプトの文を、文の名前だけにする。人に見せる文でなく、今の段と止まった理由を読むために使う。段の名前と足りない権限だけは、値も受ける
const TEXTS = { ...Object.fromEntries(SETUP_TEXTS.map((name) => [name, `[${name}]`])), progress: "[progress] {{step}}", denied: "[denied] {{permissions}}" } as Record<(typeof SETUP_TEXTS)[number], string>;
/** スクリプトが始めた段の行と、知らせる段 */
const STEP_LINES: ReadonlyMap<string, CloudSetupStep> = new Map([
  ["[progress] [stepLook]", "look"],
  ["[progress] [stepServices]", "services"],
  ["[progress] [stepPool]", "pool"],
  ["[progress] [stepProvider]", "provider"],
  ["[progress] [stepRole]", "role"],
  ["[progress] [stepPermission]", "permission"],
]);

/** スクリプトが止まった理由。最後の行が理由の文で、知らせる種類に無い理由は other にする */
function failureOf({ stderr }: CommandResult): SetupFailure {
  const [name, ...words] = (stderr.trimEnd().split("\n").at(-1) ?? "").split(" ");
  const problem = cloudSetupFailure.options.find((known) => name === `[${known}]`) ?? "other";
  // クラウドの文から読んだ名前なので、権限の名前の形のものだけを知らせる
  const missing = problem === "denied" ? words.filter((word) => cloudSetupPermission.safeParse(word).success) : [];
  return new SetupFailure(problem, missing.slice(0, CLOUD_SETUP_PERMISSIONS_MAX));
}

/** スクリプトの出力から、始めた段を順に知らせる。段は先へだけ進むので、調べ直しでは前の段に戻さない */
function stepReader(onStep: (step: CloudSetupStep) => void): (text: string) => void {
  let rest = "";
  let last = -1;
  return (text) => {
    const lines = `${rest}${text}`.split("\n");
    rest = (lines.pop() ?? "").slice(-OUTPUT_TAIL_CHARS);
    for (const line of lines) {
      const step = STEP_LINES.get(line);
      if (step === undefined || cloudSetupStep.options.indexOf(step) <= last) continue;
      last = cloudSetupStep.options.indexOf(step);
      onStep(step);
    }
  };
}

/** ログインの CLI を起こし、開く URL が出るのを待つ。`exited` は終了コード */
function startLogin(box: SetupContainer, login: SetupLogin, signal: AbortSignal) {
  const cli = box.start(login.command);
  const shown = once<Shown>();
  let output = "";
  cli.onOutput((text) => {
    output = `${output}${text}`.slice(-OUTPUT_TAIL_CHARS);
    const found = login.shownIn(output);
    if (found !== null) shown.resolve(found);
  });
  const exited = cli.exited.catch(() => 1);
  // URL を出さずに終わった
  void exited.then(() => shown.reject(new SetupFailure("other")));
  signal.addEventListener("abort", () => cli.kill(), { once: true });
  return { shown: shown.promise, exited, write: cli.write };
}

type Progress = { readonly setup: Setup; readonly box: SetupContainer; readonly deps: CloudSetupDeps; readonly report: (report: CloudSetupReport) => void };

/** ログインを済ませる。ログインを待つ期限を過ぎたら止める */
async function logIn({ setup, box, deps, report }: Progress, login: SetupLogin): Promise<void> {
  const { order: { setup_id }, abort } = setup;
  const { signal } = abort;
  if (!(await login.prepare(box, signal))) throw new SetupFailure("other");
  const cli = startLogin(box, login, signal);
  const shown = await untilAborted(cli.shown, signal, stopped);
  const key: LoginKey | null = login.takesCode ? await createLoginKey(deps.now, CLOUD_SETUP_LOGIN_SECONDS * 1000) : null;
  const timer = setTimeout(() => abort.abort(), CLOUD_SETUP_LOGIN_SECONDS * 1000);
  try {
    report({ setup_id, kind: "waiting", ...shown, public_key: key?.publicKey ?? null });
    if (key !== null) {
      // コードを待つ間に CLI が終わったら、ログインは通らない
      const pasted = await untilAborted(Promise.race([setup.code.promise, cli.exited.then(() => null)]), signal, stopped);
      if (pasted === null) throw new SetupFailure("login");
      // 受け取ったらすぐ知らせ、サーバーに暗号文を消させる
      report({ setup_id, kind: "received" });
      const opened = await key.open(pasted.sealed);
      if ("problem" in opened) throw new SetupFailure("login");
      cli.write(`${opened.code}\n`);
    }
    if ((await untilAborted(cli.exited, signal, stopped)) !== 0) throw new SetupFailure("login");
  } finally {
    clearTimeout(timer);
  }
}

/** 対象を決める。2 つ以上あるときだけ、人が選ぶのを待つ。準備のスクリプトに渡す環境変数を返す */
async function chooseTarget({ setup, box, deps, report }: Progress, login: SetupLogin): Promise<Readonly<Record<string, string>>> {
  const { order: { setup_id }, abort: { signal } } = setup;
  const listed = await login.targets(box, signal);
  if (listed === "unreadable") throw new SetupFailure("other");
  const targets = listed?.slice(0, CLOUD_SETUP_TARGETS_MAX) ?? null;
  const remaining = (listed?.length ?? 0) - (targets?.length ?? 0);
  if (remaining > 0) deps.onProblem("cloud_setup_targets_cut");
  let target = targets?.[0] ?? null;
  // ログインはできたが、使えるアカウントかプロジェクトが無い
  if (targets !== null && target === null) throw new SetupFailure("denied");
  if (targets !== null && targets.length > 1) {
    report({ setup_id, kind: "choosing", signed_in_as: null, targets, ...(remaining === 0 ? {} : { remaining_targets: remaining }) });
    const chosen = (await untilAborted(setup.check.promise, signal, stopped)).target;
    target = { ...chosen, name: null };
  }
  const env = await login.choose(box, target, signal);
  if (env === null) throw new SetupFailure("other");
  return env;
}

/** 準備のスクリプトを打つ。止まったら、その理由の失敗を投げる */
async function runScript({ setup, box, deps, report }: Progress, env: Readonly<Record<string, string>>, step: { readonly mode: "check" } | { readonly mode: "apply"; readonly seen: string }): Promise<string> {
  const { order: { setup_id, cloud, issuer, subject, expires_at }, abort: { signal } } = setup;
  const input = setupScript({ cloud, issuer, subject, ...step, notes: [], texts: TEXTS });
  const onOutput = step.mode === "apply" ? stepReader((now) => report({ setup_id, kind: "step", step: now })) : undefined;
  const done = await box.exec(["bash", "-s"], { input, env, timeoutMs: leftOf(Date.parse(expires_at), deps.now()), signal, ...(onOutput === undefined ? {} : { onOutput }) });
  if (done.code !== 0) throw failureOf(done);
  return done.stdout;
}

/** 調べた様子を知らせの形にする。形が違えば失敗にする */
function checkedReport(setup_id: string, signed_in_as: string | null, stdout: string): CloudSetupReport {
  const { state, seen } = JSON.parse(stdout) as { readonly state: SetupResult; readonly seen: string };
  const { cloud: _cloud, issuer: _issuer, subject: _subject, ...check } = state;
  return cloudSetupReportRequest.parse({ setup_id, kind: "checked", signed_in_as: signed_in_as?.slice(0, 320) ?? null, check: { ...check, seen } });
}

/** 準備を最後まで進め、結果を返す。途中で止まれば投げる。片付けは呼び手が行う */
async function carryOut(progress: Progress): Promise<SetupResult> {
  const { setup, box, deps, report } = progress;
  const { order, abort: { signal } } = setup;
  const { setup_id, cloud, issuer, subject } = order;
  report({ setup_id, kind: "preparing" });
  await waitForImage({ prepareLogin: deps.containers.prepareLogin, signal, onImage: () => undefined, aborted: stopped, failed: (error) => error });
  if (!(await box.open(CLOUD_SETUP_TTL_SECONDS))) {
    deps.onProblem("cloud_setup_container_failed");
    throw new SetupFailure("other");
  }
  if (!(await box.installCli(cloud, signal))) {
    deps.onProblem("cloud_setup_cli_failed");
    throw new SetupFailure("other");
  }
  const login = loginOf(order);
  await logIn(progress, login);
  const env = await chooseTarget(progress, login);
  const person = await login.signedInAs(box, signal);
  report(checkedReport(setup_id, person, await runScript(progress, env, { mode: "check" })));
  const { seen } = await untilAborted(setup.apply.promise, signal, stopped);
  const read = readSetupResult(await runScript(progress, env, { mode: "apply", seen }), { cloud, issuer, subject });
  if (!read.ok) throw new SetupFailure("other");
  report({ setup_id, kind: "step", step: "save" });
  return read.result;
}

/** 準備のコンテナを消せたか、残ったか */
type Closed = "removed" | "left";
/** 前の nd ランタイムが残した準備の片付け。片付けに失敗したら、次の回に試し直す */
function createSweep(deps: CloudSetupDeps, active: ReadonlyMap<string, Setup>, closeBox: (setupId: string) => Promise<Closed>, onGone: (setupId: string) => void) {
  let state: "due" | "running" | "done" = "due";
  return {
    isDue: (): boolean => state === "due",
    again: (): void => {
      state = "due";
    },
    run: async (): Promise<void> => {
      state = "running";
      const names = await deps.containers.cloudSetups().catch(() => null);
      const left = names?.map(cloudSetupIdOf).filter((id) => id !== null).filter((id) => !active.has(id));
      const closed = await Promise.all((left ?? []).map(async (id) => ({ id, end: await closeBox(id) })));
      for (const { id, end } of closed) if (end === "removed") onGone(id);
      state = left !== undefined && closed.every(({ end }) => end === "removed") ? "done" : "due";
    },
  };
}

export function createCloudSetupManager(deps: CloudSetupDeps): CloudSetupManager {
  const active = new Map<string, Setup>();
  /** 片付けて「止め終えた」と知らせる途中の準備 */
  const stopping = new Set<string>();
  const tasks = new Set<Promise<void>>();
  const reports = createPendingReports<CloudSetupReport>((r) => r.setup_id, deps.onReport);
  const fail = (setup_id: string, problem: Failure): void => reports.add({ setup_id, kind: "failed", problem });
  const track = (task: Promise<void>): void => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };

  const closing = async (box: SetupContainer): Promise<Closed> => {
    try {
      await box.close();
      return "removed";
    } catch {
      deps.onProblem("cloud_setup_not_removed");
      return "left";
    }
  };
  // 途中だった準備は続けられない。サーバーの準備を閉じ、人が始め直せるようにする
  const sweep = createSweep(deps, active, async (id) => await closing(createSetupContainer(deps, id)), (id) => fail(id, "other"));

  const perform = async (setup: Setup): Promise<void> => {
    const { order: { setup_id, portal, expires_at }, abort } = setup;
    const box = createSetupContainer(deps, setup_id, portal?.region);
    const timer = setTimeout(() => abort.abort(), leftOf(Date.parse(expires_at), deps.now()));
    let end: CloudSetupReport | null;
    try {
      end = { setup_id, kind: "result", result: await carryOut({ setup, box, deps, report: reports.add }) };
    } catch (error) {
      if (!abort.signal.aborted && !(error instanceof SetupFailure)) deps.onProblem("cloud_setup_error");
      const { problem, missing } = error instanceof SetupFailure ? error : new SetupFailure("other");
      end = { setup_id, kind: "failed", problem, ...(missing.length === 0 ? {} : { missing_permissions: [...missing] }) };
    } finally {
      clearTimeout(timer);
    }
    // 終わりを知らせる前に片付ける。知らせを見た人の PC に、ログインが残っていない
    if ((await closing(box)) === "left") sweep.again();
    active.delete(setup_id);
    // 止めた準備は、止めた側がもう知っているか、stop の指示に答えて知らせる
    if (abort.signal.aborted) reports.drop((r) => r.setup_id === setup_id);
    else reports.add(end);
  };

  const start = (order: StartOrder): void => {
    const setup: Setup = { order, abort: new AbortController(), code: once(), check: once(), apply: once(), done: Promise.resolve() };
    active.set(order.setup_id, setup);
    setup.done = perform(setup);
    track(setup.done);
  };

  // 取り消された。進めていなくても、前の nd ランタイムの残りを消す
  const stop = async (setup_id: string): Promise<void> => {
    const going = active.get(setup_id);
    going?.abort.abort();
    await going?.done;
    // 消せなければ知らせない。サーバーがまた渡すので、次に受け取ったときにやり直す
    if ((await closing(createSetupContainer(deps, setup_id))) === "left") return;
    reports.drop((r) => r.setup_id === setup_id);
    reports.add({ setup_id, kind: "stopped" });
  };

  const take = (order: CloudSetupOrder): void => {
    const { setup_id } = order;
    if (order.kind === "stop") {
      if (stopping.has(setup_id) || reports.all().some((r) => r.setup_id === setup_id && r.kind === "stopped")) return;
      stopping.add(setup_id);
      track(stop(setup_id).finally(() => stopping.delete(setup_id)));
      return;
    }
    const setup = active.get(setup_id);
    // 終わりを知らせる前に届いた、同じ準備の指示
    if (setup === undefined && reports.all().some((r) => r.setup_id === setup_id)) return;
    if (order.kind === "start") {
      if (setup === undefined) start(order);
    } else if (setup === undefined) {
      // nd ランタイムを起こし直して、ログインと鍵を失った
      fail(setup_id, "other");
    } else if (order.kind === "code") setup.code.resolve(order);
    else if (order.kind === "check") setup.check.resolve(order);
    else setup.apply.resolve(order);
  };

  const stopAll = (): void => {
    for (const { abort } of active.values()) abort.abort();
  };

  return {
    accept: (orders) => {
      if (deps.isOn()) for (const order of orders) take(order);
    },
    reports: reports.all,
    sent: (report, isRefused) => {
      reports.drop((r) => r === report);
      if (isRefused) active.get(report.setup_id)?.abort.abort();
    },
    refresh: () => {
      if (!deps.isOn()) stopAll();
      if (sweep.isDue()) track(sweep.run());
    },
    busy: () => active.size > 0,
    close: stopAll,
    idle: async () => {
      while (tasks.size > 0) await Promise.all([...tasks]);
    },
  };
}
