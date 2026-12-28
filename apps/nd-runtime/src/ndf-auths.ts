import type { AuthReport, MachineAuthLogin } from "@nd-factory/contracts/machine-endpoint";
import { AUTH_LOGIN_TTL_SECONDS, type AuthLoginProblem, authUrl, authUserCode, NDF_AUTHS_MAX, type NdfAuthKind, type NdfAuthStatus, ndfAuthStatus, type NdfRelayAccount, type NdfRelayAccountState } from "@nd-factory/contracts/rows/local";
import { createOpeningKey, type OpeningKey } from "@nd-factory/core/sealed-code";
import type { CommandResult, CommandRunner, StreamRunner } from "./command.ts";
import { authContainerName, type ImageProgress, isImageFailure, type SessionManager } from "./session-containers.ts";
import { isErrno } from "./state.ts";

// NDF の認証のログインを、フロントからの指示で、認証ボリュームだけをマウントした一時のコンテナで行う（machine-auth.md の「フロントからの認証」）。
// Claude アカウントは ndf relay account add の 2 段階。1 段目で認可の URL を出し、このログインだけのキーペアの公開鍵を添えて知らせる。
// NDF は 1 段目でコードを待つ claude auth login をコンテナの中に残すので、2 段とも、ログインの期限まで残すコンテナへ docker exec で打つ（#705）。
// フロントが暗号化した認証コードを受け取ったら、すぐに受け取ったと知らせ（サーバーは暗号文を消す）、ここで開いて 2 段目の標準入力へ渡す。
// 平文は引数・環境変数・ファイル・ログに書かない。秘密鍵はメモリーにだけ持ち、10 分で捨てる。
// GitHub・Codex・Kiro はデバイスの形で、出力から URL とコードを拾って知らせ、相手の画面での入力を待つ。
// フロントで取り消したログインは CLI を止め、行き違いで済んでいた分は外す。認証を外す指示も、同じ形の一時のコンテナで行う。
// URL を出すまでの間は、受け取ったこと・初回の準備（イメージの組み立ての段）・CLI の起動の段階を知らせる（#691）

/** ログインの期限（ミリ秒）。サーバーの行の期限と同じ */
const LOGIN_MS = AUTH_LOGIN_TTL_SECONDS * 1000;
/** 1 段目と 2 段目のコマンドを待つ長さ */
const STEP_MS = 120_000;
/** 準備の間、同じ段階を送り直す間隔。サーバーは受けるたびにログインの期限を延ばし、フロントは届かなくなったら応答が無いと出す */
const PREPARING_RESEND_MS = 20_000;
/** 状態を読み直す間隔 */
const STATUS_INTERVAL_MS = 10 * 60_000;
/** CLI が無い（session.sh の終了コード） */
const CLI_MISSING = 127;
/** 使うセッションが動いているので外せない（session.sh の終了コード） */
const ACCOUNT_IN_USE = 16;

export type NdfAuthDeps = {
  docker: CommandRunner;
  stream: StreamRunner;
  authArgs: SessionManager["authArgs"];
  authHoldArgs: SessionManager["authHoldArgs"];
  authExecArgs: SessionManager["authExecArgs"];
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
  /** 間隔を過ぎていれば、状態を読み直す（イメージがまだ無ければ読まない）。起動の後の初回は、前の nd ランタイムが残したログインの待ちのコンテナを消す */
  refresh(): void;
  idle(): Promise<void>;
  /** ログインを進めているか、フロントの認証コードを待っている（鍵はこのプロセスのメモリだけにある） */
  busy(): boolean;
};

// eslint-disable-next-line no-control-regex -- 端末の色の制御文字を落とす
const plain = (text: string): string => text.replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, "");
const URL_PATTERN = /https:\/\/[^\s"'<>]+/;
const CODE_PATTERN = /\b([A-Z0-9]{4,}-[A-Z0-9]{4,})\b/;

/** 出力から認可の URL を拾う。形の正本に合わなければ null */
export function urlIn(text: string): string | null {
  const found = URL_PATTERN.exec(plain(text))?.[0] ?? null;
  return found !== null && authUrl.safeParse(found).success ? found : null;
}

/** 出力からデバイスのコードを拾う */
export function codeIn(text: string): string | null {
  const found = CODE_PATTERN.exec(plain(text))?.[1] ?? null;
  return found !== null && authUserCode.safeParse(found).success ? found : null;
}

/** NDF の結果 JSON のうち、ログインで読む所。status は ok か stopped、kind は stopped の cause.kind */
export type NdfResult = { status: "ok" | "stopped"; kind: string | null; summary: string; urls: string[] };

/** ndf relay account add の標準出力（結果 JSON の 1 行）を読む。形が違えば null */
export function ndfResultOf(stdout: string): NdfResult | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { status, summary, items, cause } = parsed as { status?: unknown; summary?: unknown; items?: unknown; cause?: unknown };
  if ((status !== "ok" && status !== "stopped") || typeof summary !== "string" || !Array.isArray(items)) return null;
  const kind = typeof cause === "object" && cause !== null && typeof (cause as { kind?: unknown }).kind === "string" ? (cause as { kind: string }).kind : null;
  if (status === "stopped" && kind === null) return null;
  const urls = items.flatMap((item: unknown) => {
    const url = typeof item === "object" && item !== null ? (item as { url?: unknown }).url : undefined;
    return authUrl.safeParse(url).success ? [url as string] : [];
  });
  return { status, kind, summary, urls };
}

/** 止まった NDF の結果を、フロントへ返す失敗の種類に分ける。種類と summary の文で見分け、当たらなければ cli_failed */
const STOPPED_PROBLEMS: readonly { kind: string; summary: RegExp; problem: AuthLoginProblem }[] = [
  { kind: "precondition", summary: /PATH に無い/, problem: "cli_missing" },
  { kind: "precondition", summary: /期限切れ/, problem: "expired" },
  { kind: "refused", summary: /ログインが通らなかった/, problem: "rejected" },
  { kind: "invalid", summary: /認可コード/, problem: "rejected" },
  { kind: "refused", summary: /が使っている/, problem: "account_in_use" },
];
function stoppedProblem(result: NdfResult): AuthLoginProblem {
  return STOPPED_PROBLEMS.find((p) => p.kind === result.kind && p.summary.test(result.summary))?.problem ?? "cli_failed";
}

type StatusOutput = {
  github?: string;
  github_workflow_missing?: unknown;
  codex?: string;
  kiro?: string;
  accounts?: Partial<Record<"name" | "kind" | "email" | "org_name" | "state" | "percent" | "five_hour" | "seven_day" | "five_hour_resets_at" | "seven_day_resets_at" | "pinned" | "fetched_at" | "error", unknown>>[];
};

// ndf relay account list の state の文言と、送る符号。「使用率を取れなかった（<符号>）」だけは後ろに理由が付くので、頭で見分ける
const RELAY_STATES: Readonly<Record<string, NdfRelayAccountState>> = { 使える: "usable", 上限: "limited", 残量不明: "unknown", 再登録が要る: "relogin", broken: "broken" };
const UNREADABLE_PREFIX = "使用率を取れなかった";
const relayStateOf = (value: unknown): NdfRelayAccountState => {
  if (typeof value !== "string") return "unknown";
  return RELAY_STATES[value] ?? (value.startsWith(UNREADABLE_PREFIX) ? "unreadable" : "unknown");
};
const textOf = (value: unknown, max: number): string | null => (typeof value === "string" && value !== "" ? value.slice(0, max) : null);

const stateOf = (value: unknown): NdfAuthStatus["state"] => (value === "ready" || value === "relogin" ? value : "unset");
const percentOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null);
const isoOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

/** session.sh の status の出力を、サーバーへ送る状態にする。Claude アカウントは ndf relay account list の行の項目を、並びを保って残す（#1238） */
export function statusesOf(stdout: string): NdfAuthStatus[] {
  let parsed: StatusOutput;
  try {
    parsed = JSON.parse(stdout) as StatusOutput;
  } catch {
    return [];
  }
  const device = (["github", "codex", "kiro"] as const).map((kind): NdfAuthStatus => ({ kind, name: null, state: stateOf(parsed[kind]), usage_percent: null, resets_at: null, ...(kind === "github" && parsed.github_workflow_missing === true ? { workflow_missing: true } : {}) }));
  const accounts = (parsed.accounts ?? []).map((a): unknown => {
    const five = percentOf(a.five_hour);
    const seven = percentOf(a.seven_day);
    // 使用率は高い方の窓と、その戻る時刻
    const useFive = five !== null && (seven === null || five >= seven);
    const state = relayStateOf(a.state);
    const account: NdfRelayAccount = {
      kind: a.kind === "api_key" ? "api_key" : "oauth",
      email: textOf(a.email, 320),
      org_name: textOf(a.org_name, 200),
      state,
      percent: percentOf(a.percent),
      five_hour: five,
      seven_day: seven,
      five_hour_resets_at: isoOf(a.five_hour_resets_at),
      seven_day_resets_at: isoOf(a.seven_day_resets_at),
      pinned: a.pinned === true,
      fetched_at: isoOf(a.fetched_at),
      error: textOf(a.error, 200),
    };
    return { kind: "claude", name: a.name, state: state === "relogin" || state === "broken" ? "relogin" : "ready", usage_percent: useFive ? five : seven, resets_at: isoOf(useFive ? a.five_hour_resets_at : a.seven_day_resets_at), account };
  });
  return [...device, ...accounts.flatMap((a) => (ndfAuthStatus.safeParse(a).success ? [a as NdfAuthStatus] : []))].slice(0, NDF_AUTHS_MAX);
}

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

/** 投げられたものを失敗の種類にする。Docker が無ければ cli_missing、ほかは cli_failed */
const failureOf = (error: unknown): LoginFailure => (error instanceof LoginFailure ? error : new LoginFailure(isErrno(error, "ENOENT") ? "cli_missing" : "cli_failed"));

/**
 * 一時のコンテナを打つ引数。イメージの用意を待つ間にログインを取り消したら、用意の終わりを待たずに `cancelled` で投げる。
 * 用意そのものは、ほかのログインとセッションが同じものを待つので止めない。`steps` には、組み立ての進み具合と、用意が済んで CLI を起こすことを知らせる
 */
async function argsOf(build: (onImage?: (progress: ImageProgress) => void) => Promise<string[] | null>, signal?: AbortSignal, steps?: Preparing): Promise<string[]> {
  const building = build(steps?.image).catch((error: unknown) => {
    // 初回の準備の失敗は、CLI の失敗とまとめずに知らせる
    throw isImageFailure(error) ? new LoginFailure("image_failed") : error;
  });
  let built: string[] | null;
  if (signal === undefined) {
    built = await building;
  } else {
    let onAbort = (): void => undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new LoginFailure("cancelled"));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    // 取り消した後に用意が失敗しても、拾わずに捨てる
    building.catch(() => undefined);
    try {
      built = await Promise.race([building, aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }
  if (built === null) throw new LoginFailure("cli_failed");
  steps?.starting();
  return built;
}

/** ログインと認証を外す操作を打つ、一時のコンテナ */
type AuthContainers = ReturnType<typeof createAuthContainers>;
function createAuthContainers(deps: NdfAuthDeps) {
  const stop = (loginId: string) => deps.docker(["rm", "--force", authContainerName(loginId)], { timeoutMs: STEP_MS }).catch(() => undefined);
  /** 引数を作ってから `docker` を打つ。取り消したら打たない */
  const dockerOf = async (build: () => Promise<readonly string[]>, signal?: AbortSignal, input?: string): Promise<CommandResult> => {
    try {
      const built = await build();
      if (signal?.aborted === true) throw new LoginFailure("cancelled");
      return await deps.docker(built, { timeoutMs: STEP_MS, ...(signal === undefined ? {} : { signal }), ...(input === undefined ? {} : { input }) });
    } catch (error) {
      throw failureOf(error);
    }
  };
  const run = async (command: readonly string[]) => await dockerOf(() => argsOf((onImage) => deps.authArgs(command, true, undefined, onImage)));
  /** Claude アカウントのログインの待ちを残すコンテナを起動する。同じ名前の残り（起こし直す前に受けた同じログイン）は先に消す */
  const hold = async (loginId: string, signal: AbortSignal, steps: Preparing): Promise<void> => {
    const started = await dockerOf(async () => {
      const built = await argsOf((onImage) => deps.authHoldArgs(authContainerName(loginId), AUTH_LOGIN_TTL_SECONDS, onImage), signal, steps);
      await stop(loginId);
      return built;
    }, signal);
    if (started.code !== 0) throw new LoginFailure("cli_failed");
  };
  /** 待ちを残したコンテナで打つ。コンテナがもう無い（期限で終わった）ときは expired */
  const held = async (loginId: string, command: readonly string[], signal: AbortSignal, input?: string): Promise<CommandResult> => {
    const result = await dockerOf(async () => deps.authExecArgs(authContainerName(loginId), command), signal, input);
    if (result.code !== 0 && result.stdout.trim() === "" && /no such container|is not running/i.test(result.stderr)) throw new LoginFailure("expired");
    return result;
  };
  /** 認証ボリュームから認証を 1 つ消す */
  const logout = async (kind: NdfAuthKind, name: string | null): Promise<void> => {
    const result = await run(["logout", kind, ...(name === null ? [] : [name])]);
    if (result.code !== 0) throw new LoginFailure(result.code === ACCOUNT_IN_USE ? "account_in_use" : "cli_failed");
  };

  return { stop, hold, held, logout };
}

/** 前の nd ランタイムが残した、ログインの待ちのコンテナを消す。進めているログイン（`live` の ID）の分は残す。読めなければ次の回に試す */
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
    await Promise.all(names.filter((name) => !kept.has(name)).map((name) => deps.docker(["rm", "--force", name], { timeoutMs: STEP_MS }).catch(() => undefined)));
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
      const built = await deps.authArgs(["status"], build);
      if (built === null) return;
      const result = await deps.docker(built, { timeoutMs: STEP_MS });
      if (result.code !== 0) return;
      statuses = statusesOf(result.stdout);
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

/** ndf relay account add の結果 JSON を読む。CLI が無ければ cli_missing、形か終了コードが食い違えば ndf_mismatch */
function readNdf(result: CommandResult, onProblem: NdfAuthDeps["onProblem"]): NdfResult {
  if (result.code === CLI_MISSING) throw new LoginFailure("cli_missing");
  const read = ndfResultOf(result.stdout);
  if (read === null || (read.status === "ok") !== (result.code === 0)) {
    onProblem("ndf_result_mismatch");
    throw new LoginFailure("ndf_mismatch");
  }
  return read;
}

/** 止まった NDF の結果を失敗にする。種類に分けられなければ、NDF の理由の種類を残す */
function stoppedFailure(read: NdfResult, onProblem: NdfAuthDeps["onProblem"]): LoginFailure {
  const problem = stoppedProblem(read);
  if (problem === "cli_failed") onProblem(`ndf_stopped_${read.kind ?? "unknown"}`);
  return new LoginFailure(problem);
}

/** ログインの 2 つの形（Claude アカウントとデバイス）が共に使うもの */
type LoginParts = { deps: NdfAuthDeps; reports: Reports; containers: AuthContainers; statuses: StatusReader };

type ClaudeLogins = ReturnType<typeof createClaudeLogins>;
function createClaudeLogins({ deps, reports, containers, statuses }: LoginParts) {
  /** 認証コードを待つ Claude アカウントのログインの鍵 */
  const keys = new Map<string, { key: OpeningKey; name: string; until: number }>();

  // Claude アカウントの 1 段目。NDF は認可の URL を items に載せ、コードの入力を待って input_missing（終了コード 3）で止まる。
  // 待ちを残すコンテナを起動してから打ち、URL と公開鍵を添えて知らせる。待ちに進めなければ、コンテナを消す
  const claudeUrl = async (login: MachineAuthLogin, name: string, signal: AbortSignal): Promise<void> => {
    const key = await createOpeningKey();
    const steps = reports.preparing(login.login_id);
    let waiting = false;
    try {
      const result = await (async () => {
        await containers.hold(login.login_id, signal, steps);
        return await containers.held(login.login_id, ["login", "claude-url", name], signal);
      })().finally(steps.stop);
      if (signal.aborted) throw new LoginFailure("cancelled");
      const read = readNdf(result, deps.onProblem);
      if (read.status === "stopped" && read.kind !== "input_missing") throw stoppedFailure(read, deps.onProblem);
      const url = read.urls[0];
      if (url === undefined) {
        deps.onProblem("ndf_result_mismatch");
        throw new LoginFailure("ndf_mismatch");
      }
      keys.set(login.login_id, { key, name, until: deps.now() + LOGIN_MS });
      reports.report({ login_id: login.login_id, kind: "waiting", url, user_code: null, public_key: key.publicKey });
      waiting = true;
    } finally {
      if (!waiting) await containers.stop(login.login_id);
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
      const result = await containers.held(login.login_id, ["login", "claude-code", opening.name], signal, `${code}\n`);
      // 違うコードは refused、待ちが無いか期限切れは precondition で止まる
      const read = readNdf(result, deps.onProblem);
      if (read.status === "stopped") throw stoppedFailure(read, deps.onProblem);
    } finally {
      await containers.stop(login.login_id);
    }
    // デバイスの形と同じく、新しい状態を先に読む。フロントは成功を見ると読み直しを止めるので、逆だと「未設定」のまま残る
    await statuses.read(true);
    reports.report({ login_id: login.login_id, kind: "succeeded" });
  };

  return { keys, url: claudeUrl, code: claudeCode };
}

type DeviceLogins = ReturnType<typeof createDeviceLogins>;
function createDeviceLogins({ deps, reports, containers, statuses }: LoginParts) {
  /** 済んだデバイスの形のログイン。取り消しと行き違っていたら外す */
  const finished = new Map<string, { kind: NdfAuthKind; until: number }>();

  // デバイスの形。URL とコードが出たら知らせ、終わるまで（10 分まで）待つ
  const device = async (login: MachineAuthLogin, signal: AbortSignal): Promise<void> => {
    const steps = reports.preparing(login.login_id);
    const built = await argsOf((onImage) => deps.authArgs(["login", login.kind], true, authContainerName(login.login_id), onImage), signal, steps).finally(steps.stop);
    if (signal.aborted) throw new LoginFailure("cancelled");
    const proc = deps.stream(built);
    signal.addEventListener("abort", () => proc.kill(), { once: true });
    let output = "";
    let waiting = false;
    let pressed = false;
    proc.onOutput((text) => {
      output = `${output}${text}`.slice(-8_000);
      // gh は、ブラウザーを開く前に Enter を待つ。開けないので、そのまま進める
      if (!pressed && /press enter/i.test(output)) {
        pressed = true;
        proc.write("\n");
      }
      const url = urlIn(output);
      const code = codeIn(output);
      if (!waiting && url !== null && code !== null) {
        waiting = true;
        reports.report({ login_id: login.login_id, kind: "waiting", url, user_code: code, public_key: null });
      }
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
      void containers.stop(login.login_id);
    }, LOGIN_MS);
    let code: number;
    try {
      code = await proc.exited;
    } catch (error) {
      throw new LoginFailure(isErrno(error, "ENOENT") ? "cli_missing" : "cli_failed");
    } finally {
      clearTimeout(timer);
    }
    if (code === 0) finished.set(login.login_id, { kind: login.kind, until: deps.now() + LOGIN_MS });
    if (timedOut) throw new LoginFailure("expired");
    if (code === CLI_MISSING) throw new LoginFailure("cli_missing");
    if (code !== 0 || !waiting) throw new LoginFailure("cli_failed");
    // フロントは成功を見ると読み直しを止めるので、新しい状態（権限を足した後など）を先に読む
    await statuses.read(true);
    reports.report({ login_id: login.login_id, kind: "succeeded" });
  };

  return { finished, login: device };
}

async function handleLogin(parts: LoginParts & { claude: ClaudeLogins; devices: DeviceLogins }, login: MachineAuthLogin, signal: AbortSignal): Promise<void> {
  const { deps, reports, containers, statuses, claude, devices } = parts;
  try {
    if (login.removal === true) {
      await containers.logout(login.kind, login.name);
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
      await devices.login(login, signal);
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
  const containers = createAuthContainers(deps);
  const statuses = createStatusReader(deps);
  const logins: LoginParts = { deps, reports, containers, statuses };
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
    await containers.stop(loginId);
    // 同じログインの古い知らせ（成功など）は送らない
    reports.drop((r) => r.login_id === loginId);
    const done = devices.finished.get(loginId);
    try {
      if (done !== undefined) await containers.logout(done.kind, null);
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
    busy: () => working.size > 0 || [...claude.keys.values()].some(({ until }) => deps.now() < until),
  };
}
