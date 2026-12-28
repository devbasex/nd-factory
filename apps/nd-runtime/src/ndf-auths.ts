import type { AuthReport, MachineAuthLogin } from "@nd-factory/contracts/machine-endpoint";
import type { SessionJobName, SessionJobs } from "@nd-factory/contracts/runtime-channel";
import type { AuthStep, DeviceKind } from "@nd-factory/contracts/runtime-channel/auth";
import { AUTH_LOGIN_TTL_SECONDS, type AuthLoginProblem, type NdfAuthKind, type NdfAuthStatus } from "@nd-factory/contracts/rows/local";
import { createOpeningKey, type OpeningKey } from "@nd-factory/core/sealed-code";
import { authContainerName, type ImageProgress, isImageFailure, type SessionManager } from "./session-containers.ts";
import { CLI_MISSING } from "./session-jobs/auth-logins.ts";
import { isErrno } from "./state.ts";

// NDF の認証のログインを、フロントからの指示で、認証ボリュームだけをマウントした一時のコンテナで行う（machine-auth.md の「フロントからの認証」）。
// Claude アカウントは ndf relay account add の 2 段階。1 段目で認可の URL を出し、このログインだけのキーペアの公開鍵を添えて知らせる。
// CLI を動かして出力を読むのは、認証の仕事（session-jobs/auth-logins.ts）で、nd ランタイムのコンテナの部分に任せ、動かない間は本体で行う。
// ここは、サービスとの受け渡し・鍵・期限・イメージの用意を持つ。
// NDF は 1 段目でコードを待つ claude auth login をコンテナの中に残すので、2 段とも、ログインの期限まで残すコンテナへ docker exec で打つ（#705）。
// フロントが暗号化した認証コードを受け取ったら、すぐに受け取ったと知らせ（サーバーは暗号文を消す）、ここで開いて 2 段目の標準入力へ渡す。
// 平文は引数・環境変数・ファイル・ログに書かない。秘密鍵はメモリーにだけ持ち、10 分で捨てる。
// GitHub・Codex・Kiro はデバイスの形で、出力から URL とコードを拾って知らせ、相手の画面での入力を待つ。
// フロントで取り消したログインは CLI を止め、行き違いで済んでいた分は外す。認証を外す指示も、同じ形の一時のコンテナで行う。
// URL を出すまでの間は、受け取ったこと・初回の準備（イメージの組み立ての段）・CLI の起動の段階を知らせる（#691）

/** ログインの期限（ミリ秒）。サーバーの行の期限と同じ */
const LOGIN_MS = AUTH_LOGIN_TTL_SECONDS * 1000;
/** 準備の間、同じ段階を送り直す間隔。サーバーは受けるたびにログインの期限を延ばし、フロントは届かなくなったら応答が無いと出す */
const PREPARING_RESEND_MS = 20_000;
/** 状態を読み直す間隔 */
const STATUS_INTERVAL_MS = 10 * 60_000;
/** 始めた側だけが CLI を持つので、同じ側に頼み続ける仕事 */
export const DEVICE_JOBS = ["auth_device_open", "auth_device_wait", "auth_login_stop"] as const satisfies readonly SessionJobName[];
export type DeviceJobs = Pick<SessionJobs, (typeof DEVICE_JOBS)[number]>;

export type NdfAuthDeps = {
  /** 認証の仕事。コンテナの部分に任せ、動かない間は本体で行う */
  jobs: Pick<SessionJobs, "auth_login_url" | "auth_login_code" | "auth_login_stop" | "auth_logout" | "read_auth_statuses">;
  /** デバイスの形のログインを頼む側を、試す順に並べたもの。最後は本体 */
  deviceSides: () => readonly DeviceJobs[];
  prepareLogin: SessionManager["prepareLogin"];
  authHolds: SessionManager["authHolds"];
  now: () => number;
  /** 送る知らせか状態ができた */
  onReport: () => void;
  onProblem: (reason: string) => void;
};

export type NdfAuthManager = {
  /** 受け取ったログインと認証を外す指示を裏で進め、フロントで取り消したログイン（`cancelled`）を止める。処理中のものは二重に受けない */
  accept(logins: readonly MachineAuthLogin[], cancelled?: readonly string[]): void;
  /** まだ送っていない知らせ */
  reports(): readonly AuthReport[];
  /** まだ送っていない状態。無ければ undefined */
  statuses(): readonly NdfAuthStatus[] | undefined;
  sent(reports: readonly AuthReport[], statuses: readonly NdfAuthStatus[] | undefined): void;
  /** 間隔を過ぎていれば、状態を読み直す（イメージがまだ無ければ読まない）。起動の後の初回は、前の nd ランタイムが残したログインのコンテナを消す */
  refresh(): void;
  idle(): Promise<void>;
  /** ログインを進めているか、フロントの認証コードを待っている（鍵はこのプロセスのメモリだけにある） */
  busy(): boolean;
  /** 仕事を頼んでいる途中のログインがあるか。真の間にコンテナの部分を替えると、ログインが失われる */
  working(): boolean;
};

/** URL を出すまでの段階の知らせ方 */
type Preparing = { image: (progress: ImageProgress) => void; starting: () => void; stop: () => void };

class LoginFailure extends Error {
  readonly problem: AuthLoginProblem;
  constructor(problem: AuthLoginProblem) {
    super(problem);
    this.problem = problem;
  }
}

/** サーバーへまだ送っていない知らせ */
type Reports = ReturnType<typeof createReports>;
function createReports(onReport: () => void) {
  let pending: AuthReport[] = [];

  // 同じログインの知らせは、1 回の要求に 1 つずつしか載せられない。準備の知らせは、ほかの知らせに置き換わる
  const report = (r: AuthReport): void => {
    if (r.kind === "preparing" && pending.some((p) => p.login_id === r.login_id && p.kind !== "preparing")) return;
    pending = [...pending.filter((p) => !(p.login_id === r.login_id && (p.kind === r.kind || p.kind === "preparing"))), r];
    onReport();
  };
  /**
   * URL を出すまでの段階を知らせ、間隔ごとに送り直す。返す関数で送り直しを止める。
   * イメージの組み立ての進み具合を受ける関数を添える
   */
  const preparing = (loginId: string): Preparing => {
    let last: AuthReport = { login_id: loginId, kind: "preparing", phase: "starting", steps: null };
    const send = (next: AuthReport): void => {
      last = next;
      report(next);
    };
    send(last);
    const timer = setInterval(() => report({ ...last }), PREPARING_RESEND_MS);
    return {
      image: ({ step, total }) => send({ login_id: loginId, kind: "preparing", phase: "image", steps: step === null || total === null ? null : { step: Math.min(step, total), total } }),
      starting: () => send({ login_id: loginId, kind: "preparing", phase: "starting", steps: null }),
      stop: () => clearInterval(timer),
    };
  };
  const fail = (loginId: string, problem: AuthLoginProblem): void => report({ login_id: loginId, kind: "failed", problem });

  return {
    pending: (): readonly AuthReport[] => pending,
    report,
    preparing,
    fail,
    drop: (gone: (r: AuthReport) => boolean): void => {
      pending = pending.filter((r) => !gone(r));
    },
  };
}

/** 仕事の結果の、調べるための理由を残し、失敗なら投げる */
function settle({ problem, trouble }: AuthStep, onProblem: NdfAuthDeps["onProblem"]): void {
  if (trouble !== null) onProblem(trouble);
  if (problem !== null) throw new LoginFailure(problem);
}

/**
 * イメージを用意する。待つ間にログインを取り消したら、用意の終わりを待たずに `cancelled` で投げる。
 * 用意そのものは、ほかのログインとセッションが同じものを待つので止めない。`steps` には、組み立ての進み具合と、用意が済んで CLI を起こすことを知らせる
 */
async function prepare(prepareLogin: NdfAuthDeps["prepareLogin"], signal: AbortSignal, steps: Preparing): Promise<void> {
  const preparing = prepareLogin(steps.image).catch((error: unknown) => {
    // 初回の準備の失敗は、CLI の失敗とまとめずに知らせる
    if (isImageFailure(error)) throw new LoginFailure("image_failed");
    throw isErrno(error, "ENOENT") ? new LoginFailure("cli_missing") : error;
  });
  let onAbort = (): void => undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new LoginFailure("cancelled"));
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  // 取り消した後に用意が失敗しても、拾わずに捨てる
  preparing.catch(() => undefined);
  try {
    await Promise.race([preparing, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
  steps.starting();
}

/** ログインの CLI とコンテナを止める。止められなくても、コンテナは期限で終わる */
const stopLogin = async (jobs: Pick<SessionJobs, "auth_login_stop">, login_id: string): Promise<void> => void (await jobs.auth_login_stop({ login_id }).catch(() => undefined));

/** 認証ボリュームから認証を 1 つ消す */
async function logout({ jobs, prepareLogin, onProblem }: NdfAuthDeps, kind: NdfAuthKind, account: string | null): Promise<void> {
  await prepareLogin(() => undefined);
  settle(await jobs.auth_logout({ kind, account }), onProblem);
}

/** 前の nd ランタイムが残した、ログインのコンテナを消す。進めているログイン（`live` の ID）の分は残す。読めなければ次の回に試す */
function createHoldSweep(deps: NdfAuthDeps, live: () => string[]) {
  let swept: "no" | "running" | "done" = "no";
  const sweepHolds = async (): Promise<void> => {
    swept = "running";
    const names = await deps.authHolds().catch(() => null);
    if (names === null) {
      swept = "no";
      return;
    }
    const kept = new Set(live().map(authContainerName));
    await Promise.all(names.filter((name) => !kept.has(name)).map((name) => stopLogin(deps.jobs, name.slice(authContainerName("").length))));
    swept = "done";
  };

  return { due: () => swept === "no", run: sweepHolds };
}

/** 認証の状態の読み直しと、まだ送っていない状態 */
type StatusReader = ReturnType<typeof createStatusReader>;
function createStatusReader(deps: NdfAuthDeps) {
  let statuses: NdfAuthStatus[] | undefined;
  let statusAt: number | null = null;
  let statusTail: Promise<void> = Promise.resolve();

  const readStatusesOnce = async (build: boolean): Promise<void> => {
    try {
      if (build) await deps.prepareLogin(() => undefined);
      const read = await deps.jobs.read_auth_statuses({});
      if (read.statuses === null) return;
      statuses = read.statuses;
      deps.onReport();
    } catch {
      deps.onProblem("ndf_auth_status_unreadable");
    }
  };
  // 前の読み出しを待ってから読む。並べて読むと、外す前に読み始めた古い状態で上書きする
  const readStatuses = async (build: boolean): Promise<void> => {
    statusAt = deps.now();
    statusTail = statusTail.then(() => readStatusesOnce(build));
    await statusTail;
  };

  return {
    read: readStatuses,
    due: () => statusAt === null || deps.now() - statusAt >= STATUS_INTERVAL_MS,
    current: (): readonly NdfAuthStatus[] | undefined => statuses,
    sent: (sentStatuses: readonly NdfAuthStatus[] | undefined): void => {
      if (sentStatuses !== undefined && sentStatuses === statuses) statuses = undefined;
    },
  };
}

/** ログインの 2 つの形（Claude アカウントとデバイス）が共に使うもの */
type LoginParts = { deps: NdfAuthDeps; reports: Reports; statuses: StatusReader };

type ClaudeLogins = ReturnType<typeof createClaudeLogins>;
function createClaudeLogins({ deps, reports, statuses }: LoginParts) {
  /** 認証コードを待つ Claude アカウントのログインの鍵 */
  const keys = new Map<string, { key: OpeningKey; name: string; until: number }>();

  /** 取り消したら、コンテナを消して、打っている途中の CLI を終わらせる */
  const stopOnAbort = (login_id: string, signal: AbortSignal): void => signal.addEventListener("abort", () => void stopLogin(deps.jobs, login_id), { once: true });

  // Claude アカウントの 1 段目。待ちを残すコンテナの中で認可の URL を出させ、公開鍵を添えて知らせる。待ちに進めなければ、コンテナを消す
  const claudeUrl = async (login: MachineAuthLogin, name: string, signal: AbortSignal): Promise<void> => {
    const key = await createOpeningKey();
    const steps = reports.preparing(login.login_id);
    let waiting = false;
    try {
      const { url, ...step } = await (async () => {
        await prepare(deps.prepareLogin, signal, steps);
        stopOnAbort(login.login_id, signal);
        return await deps.jobs.auth_login_url({ login_id: login.login_id, account: name });
      })().finally(steps.stop);
      if (signal.aborted) throw new LoginFailure("cancelled");
      settle(step, deps.onProblem);
      if (url === null) throw new LoginFailure("ndf_mismatch");
      keys.set(login.login_id, { key, name, until: deps.now() + LOGIN_MS });
      reports.report({ login_id: login.login_id, kind: "waiting", url, user_code: null, public_key: key.publicKey });
      waiting = true;
    } finally {
      if (!waiting) await stopLogin(deps.jobs, login.login_id);
    }
  };

  // Claude アカウントの 2 段目。受け取ったとすぐに知らせ、開いた認証コードを、1 段目のコンテナへ標準入力だけで渡す。
  // 済んでも失敗しても、待ちは使い回せないので、コンテナを消す
  const claudeCode = async (login: MachineAuthLogin, signal: AbortSignal): Promise<void> => {
    const opening = keys.get(login.login_id);
    keys.delete(login.login_id);
    reports.report({ login_id: login.login_id, kind: "received" });
    try {
      // nd ランタイムを起こし直して鍵を失ったか、期限を過ぎた
      if (opening === undefined || login.sealed === null) throw new LoginFailure("cli_failed");
      if (deps.now() >= opening.until) throw new LoginFailure("expired");
      let code: string;
      try {
        code = (await opening.key.open(login.sealed)).trim();
      } catch {
        throw new LoginFailure("rejected");
      }
      stopOnAbort(login.login_id, signal);
      settle(await deps.jobs.auth_login_code({ login_id: login.login_id, account: opening.name, code }), deps.onProblem);
    } finally {
      await stopLogin(deps.jobs, login.login_id);
    }
    // デバイスの形と同じく、新しい状態を先に読む。フロントは成功を見ると読み直しを止めるので、逆だと「未設定」のまま残る
    await statuses.read(true);
    reports.report({ login_id: login.login_id, kind: "succeeded" });
  };

  return { keys, url: claudeUrl, code: claudeCode };
}

type DeviceLogins = ReturnType<typeof createDeviceLogins>;
function createDeviceLogins({ deps, reports, statuses }: LoginParts) {
  /** 済んだデバイスの形のログイン。取り消しと行き違っていたら外す */
  const finished = new Map<string, { kind: NdfAuthKind; until: number }>();

  /**
   * 1 つの側で CLI を始め、終わるまで待って終了コードを返す。`onWaiting` は、URL とコードが出たら 1 回以上呼ぶ。
   * 始めた側の通り道が切れるなどで、終わり方が分からなければ null。始められなければ投げる
   */
  const runOn = async (side: DeviceJobs, target: { login_id: string; kind: DeviceKind }, halted: () => boolean, onWaiting: (waiting: { url: string; user_code: string }) => void): Promise<number | null> => {
    const { login_id } = target;
    await side.auth_device_open(target);
    // 始めている間に止められた
    if (halted()) void stopLogin(side, login_id);
    for (;;) {
      const next = await side.auth_device_wait({ login_id }).catch(() => ({ waiting: null, end: { code: null } }));
      if (next.waiting !== null) onWaiting(next.waiting);
      if (next.end !== null) return next.end.code;
    }
  };

  // デバイスの形。URL とコードが出たら知らせ、終わるまで（10 分まで）待つ。
  // コンテナの部分が、URL を知らせる前に始められないか失われたら、利用者にはまだ何も見えていないので、本体で始め直す
  const device = async (login: MachineAuthLogin, kind: DeviceKind, signal: AbortSignal): Promise<void> => {
    const { login_id } = login;
    const steps = reports.preparing(login_id);
    await prepare(deps.prepareLogin, signal, steps).finally(steps.stop);
    let waiting = false;
    let timedOut = false;
    let side: DeviceJobs | undefined;
    const halt = (): void => void (side !== undefined && stopLogin(side, login_id));
    const halted = (): boolean => signal.aborted || timedOut;
    const onWaiting = ({ url, user_code }: { url: string; user_code: string }): void => {
      if (waiting || halted()) return;
      waiting = true;
      reports.report({ login_id, kind: "waiting", url, user_code, public_key: null });
    };
    signal.addEventListener("abort", halt, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      halt();
    }, LOGIN_MS);
    let code: number | null = null;
    try {
      const sides = deps.deviceSides();
      for (const [at, next] of sides.entries()) {
        side = next;
        const isLast = at === sides.length - 1;
        code = await runOn(next, { login_id, kind }, halted, onWaiting).catch((error: unknown) => {
          if (isLast) throw error;
          return null;
        });
        if (code === null) await stopLogin(next, login_id);
        if (code !== null || waiting || halted()) break;
      }
    } finally {
      clearTimeout(timer);
    }
    if (code === 0) finished.set(login_id, { kind, until: deps.now() + LOGIN_MS });
    if (timedOut) throw new LoginFailure("expired");
    if (code === CLI_MISSING) throw new LoginFailure("cli_missing");
    if (code !== 0 || !waiting) throw new LoginFailure("cli_failed");
    // フロントは成功を見ると読み直しを止めるので、新しい状態（権限を足した後など）を先に読む
    await statuses.read(true);
    reports.report({ login_id, kind: "succeeded" });
  };

  return { finished, login: device };
}

async function handleLogin(parts: LoginParts & { claude: ClaudeLogins; devices: DeviceLogins }, login: MachineAuthLogin, signal: AbortSignal): Promise<void> {
  const { deps, reports, statuses, claude, devices } = parts;
  try {
    if (login.removal === true) {
      await logout(deps, login.kind, login.name);
      // フロントが「未設定」にできるよう、新しい状態を成功の知らせと一緒に送る
      await statuses.read(true);
      reports.report({ login_id: login.login_id, kind: "succeeded" });
      return;
    }
    if (login.kind === "claude") {
      if (login.state === "sent") await claude.code(login, signal);
      else if (login.name === null) throw new LoginFailure("cli_failed");
      else await claude.url(login, login.name, signal);
    } else if (login.state === "requested") {
      await devices.login(login, login.kind, signal);
    } else {
      throw new LoginFailure("cli_failed");
    }
  } catch (error) {
    // 取り消しは、止め終えた cancel が知らせる
    if (signal.aborted) return;
    if (!(error instanceof LoginFailure)) deps.onProblem("ndf_auth_error");
    reports.fail(login.login_id, error instanceof LoginFailure ? error.problem : "cli_failed");
  }
}

export function createNdfAuthManager(deps: NdfAuthDeps): NdfAuthManager {
  const working = new Set<string>();
  const tasks = new Set<Promise<void>>();
  /** 進めているログインごとの、止める合図と終わり */
  const active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  const reports = createReports(() => deps.onReport());
  const statuses = createStatusReader(deps);
  const logins: LoginParts = { deps, reports, statuses };
  const claude = createClaudeLogins(logins);
  const devices = createDeviceLogins(logins);
  const parts = { ...logins, claude, devices };
  const sweep = createHoldSweep(deps, () => [...active.keys(), ...claude.keys.keys()]);

  // フロントで取り消したログインを止める。コンテナは nd ランタイムを起こし直した後にも残るので、進めていなくても消す。
  // 取り消しが届く前に相手の画面で許可して済んでいたデバイスの形のログインは、ここで外す
  const cancel = async (loginId: string): Promise<void> => {
    claude.keys.delete(loginId);
    const going = active.get(loginId);
    going?.abort.abort();
    await going?.done;
    await stopLogin(deps.jobs, loginId);
    // 同じログインの古い知らせ（成功など）は送らない
    reports.drop((r) => r.login_id === loginId);
    const done = devices.finished.get(loginId);
    try {
      if (done !== undefined) await logout(deps, done.kind, null);
    } catch {
      // 止め終えたと知らせなければ、サーバーがまた渡すので、次に受け取ったときにやり直す
      deps.onProblem("ndf_auth_cancel_failed");
      return;
    }
    devices.finished.delete(loginId);
    reports.fail(loginId, "cancelled");
    if (going !== undefined || done !== undefined) await statuses.read(true);
  };

  const track = (task: Promise<void>): void => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };

  return {
    accept: (logins, cancelled = []) => {
      const nowMs = deps.now();
      for (const held of [claude.keys, devices.finished]) for (const [id, { until }] of held) if (nowMs >= until) held.delete(id);
      for (const id of cancelled) {
        const key = `${id}#cancelled`;
        if (working.has(key) || reports.pending().some((r) => r.login_id === id && r.kind === "failed" && r.problem === "cancelled")) continue;
        working.add(key);
        track(cancel(id).finally(() => working.delete(key)));
      }
      for (const login of logins) {
        const key = `${login.login_id}#${login.state}`;
        if (working.has(key) || reports.pending().some((r) => r.login_id === login.login_id && (r.kind === "failed" || r.kind === "succeeded" || (login.state === "requested" ? r.kind === "waiting" : r.kind === "received")))) continue;
        working.add(key);
        const abort = new AbortController();
        const done = handleLogin(parts, login, abort.signal).finally(() => {
          working.delete(key);
          if (active.get(login.login_id)?.abort === abort) active.delete(login.login_id);
        });
        active.set(login.login_id, { abort, done });
        track(done);
      }
    },
    reports: reports.pending,
    statuses: statuses.current,
    sent: (sentReports, sentStatuses) => {
      reports.drop((r) => sentReports.includes(r));
      statuses.sent(sentStatuses);
    },
    refresh: () => {
      if (sweep.due()) track(sweep.run());
      if (statuses.due()) track(statuses.read(false));
    },
    idle: async () => {
      while (tasks.size > 0) await Promise.all([...tasks]);
    },
    working: () => working.size > 0,
    busy: () => working.size > 0 || [...claude.keys.values()].some(({ until }) => deps.now() < until),
  };
}
