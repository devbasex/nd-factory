import type { AuthReport, MachineAuthLogin } from "@nd-factory/contracts/machine-endpoint";
import { AUTH_LOGIN_TTL_SECONDS, type AuthLoginProblem, authUrl, authUserCode, NDF_AUTHS_MAX, type NdfAuthStatus, ndfAuthStatus } from "@nd-factory/contracts/rows/local";
import { createOpeningKey, type OpeningKey } from "@nd-factory/core/sealed-code";
import type { CommandRunner, StreamRunner } from "./command.ts";
import type { SessionManager } from "./session-containers.ts";
import { isErrno } from "./state.ts";

// NDF の認証のログインを、画面からの指示で、認証ボリュームだけをマウントした一時のコンテナで行う（machines.md の「画面からの認証」）。
// Claude アカウントは ndf relay account add の 2 段階。1 段目で認可の URL を出し、このログインだけのキーペアの公開鍵を添えて知らせる。
// 画面が暗号化した認証コードを受け取ったら、すぐに受け取ったと知らせ（サーバーは暗号文を消す）、ここで開いて 2 段目の標準入力へ渡す。
// 平文は引数・環境変数・ファイル・ログに書かない。秘密鍵はメモリーにだけ持ち、10 分で捨てる。
// GitHub・Codex・Kiro はデバイスの形で、出力から URL とコードを拾って知らせ、相手の画面での入力を待つ

/** ログインの期限（ミリ秒）。サーバーの行の期限と同じ */
const LOGIN_MS = AUTH_LOGIN_TTL_SECONDS * 1000;
/** 1 段目と 2 段目のコマンドを待つ長さ */
const STEP_MS = 120_000;
/** 状態を読み直す間隔 */
const STATUS_INTERVAL_MS = 10 * 60_000;
/** CLI が無い（session.sh の終了コード） */
const CLI_MISSING = 127;

export type NdfAuthDeps = {
  docker: CommandRunner;
  stream: StreamRunner;
  authArgs: SessionManager["authArgs"];
  now: () => number;
  /** 送る知らせか状態ができた */
  onReport: () => void;
  onProblem: (reason: string) => void;
};

export type NdfAuthManager = {
  /** 受け取ったログインを裏で進める。処理中のログインは二重に受けない */
  accept(logins: readonly MachineAuthLogin[]): void;
  /** まだ送っていない知らせ */
  reports(): readonly AuthReport[];
  /** まだ送っていない状態。無ければ undefined */
  statuses(): readonly NdfAuthStatus[] | undefined;
  sent(reports: readonly AuthReport[], statuses: readonly NdfAuthStatus[] | undefined): void;
  /** 間隔を過ぎていれば、状態を読み直す（イメージがまだ無ければ読まない） */
  refresh(): void;
  idle(): Promise<void>;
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

type StatusOutput = {
  github?: string;
  codex?: string;
  kiro?: string;
  accounts?: { name?: unknown; error?: unknown; five_hour?: unknown; seven_day?: unknown; five_hour_resets_at?: unknown; seven_day_resets_at?: unknown }[];
};

const stateOf = (value: unknown): NdfAuthStatus["state"] => (value === "ready" || value === "relogin" ? value : "unset");
const percentOf = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null);
const isoOf = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
};

/** session.sh の status の出力を、サーバーへ送る状態にする。名前と使用率だけを残す */
export function statusesOf(stdout: string): NdfAuthStatus[] {
  let parsed: StatusOutput;
  try {
    parsed = JSON.parse(stdout) as StatusOutput;
  } catch {
    return [];
  }
  const device = (["github", "codex", "kiro"] as const).map((kind): NdfAuthStatus => ({ kind, name: null, state: stateOf(parsed[kind]), usage_percent: null, resets_at: null }));
  const accounts = (parsed.accounts ?? []).map((a): unknown => {
    const five = percentOf(a.five_hour);
    const seven = percentOf(a.seven_day);
    // 使用率は高い方の窓と、その戻る時刻
    const useFive = five !== null && (seven === null || five >= seven);
    return { kind: "claude", name: a.name, state: a.error === true ? "relogin" : "ready", usage_percent: useFive ? five : seven, resets_at: isoOf(useFive ? a.five_hour_resets_at : a.seven_day_resets_at) };
  });
  return [...device, ...accounts.flatMap((a) => (ndfAuthStatus.safeParse(a).success ? [a as NdfAuthStatus] : []))].slice(0, NDF_AUTHS_MAX);
}

class LoginFailure extends Error {
  readonly problem: AuthLoginProblem;
  constructor(problem: AuthLoginProblem) {
    super(problem);
    this.problem = problem;
  }
}

export function createNdfAuthManager(deps: NdfAuthDeps): NdfAuthManager {
  const working = new Set<string>();
  const tasks = new Set<Promise<void>>();
  /** 認証コードを待つ Claude アカウントのログインの鍵 */
  const keys = new Map<string, { key: OpeningKey; name: string; until: number }>();
  let pending: AuthReport[] = [];
  let statuses: NdfAuthStatus[] | undefined;
  let statusAt: number | null = null;
  let statusRunning = false;

  const report = (r: AuthReport): void => {
    pending = [...pending.filter((p) => !(p.login_id === r.login_id && p.kind === r.kind)), r];
    deps.onReport();
  };
  const fail = (loginId: string, problem: AuthLoginProblem): void => report({ login_id: loginId, kind: "failed", problem });

  const args = async (command: readonly string[], name?: string): Promise<string[]> => {
    const built = await deps.authArgs(command, true, name);
    if (built === null) throw new LoginFailure("cli_failed");
    return built;
  };
  const run = async (command: readonly string[], input?: string) => {
    try {
      return await deps.docker(await args(command), { timeoutMs: STEP_MS, ...(input === undefined ? {} : { input }) });
    } catch (error) {
      if (error instanceof LoginFailure) throw error;
      throw new LoginFailure(isErrno(error, "ENOENT") ? "cli_missing" : "cli_failed");
    }
  };

  const readStatuses = async (build: boolean): Promise<void> => {
    if (statusRunning) return;
    statusRunning = true;
    statusAt = deps.now();
    try {
      const built = await deps.authArgs(["status"], build);
      if (built === null) return;
      const result = await deps.docker(built, { timeoutMs: STEP_MS });
      if (result.code !== 0) return;
      statuses = statusesOf(result.stdout);
      deps.onReport();
    } catch {
      deps.onProblem("ndf_auth_status_unreadable");
    } finally {
      statusRunning = false;
    }
  };

  // Claude アカウントの 1 段目。認可の URL を出し、公開鍵を添えて知らせる
  const claudeUrl = async (login: MachineAuthLogin, name: string): Promise<void> => {
    const key = await createOpeningKey();
    const result = await run(["login", "claude-url", name]);
    if (result.code !== 0) throw new LoginFailure(result.code === CLI_MISSING ? "cli_missing" : "cli_failed");
    const url = urlIn(`${result.stdout}\n${result.stderr}`);
    if (url === null) throw new LoginFailure("cli_failed");
    keys.set(login.login_id, { key, name, until: deps.now() + LOGIN_MS });
    report({ login_id: login.login_id, kind: "waiting", url, user_code: null, public_key: key.publicKey });
  };

  // Claude アカウントの 2 段目。受け取ったとすぐに知らせ、開いた認証コードを標準入力だけで渡す
  const claudeCode = async (login: MachineAuthLogin): Promise<void> => {
    const held = keys.get(login.login_id);
    keys.delete(login.login_id);
    report({ login_id: login.login_id, kind: "received" });
    // nd ランタイムを起こし直して鍵を失ったか、期限を過ぎた
    if (held === undefined || login.sealed === null) throw new LoginFailure("cli_failed");
    if (deps.now() >= held.until) throw new LoginFailure("expired");
    let code: string;
    try {
      code = (await held.key.open(login.sealed)).trim();
    } catch {
      throw new LoginFailure("rejected");
    }
    const result = await run(["login", "claude-code", held.name], `${code}\n`);
    if (result.code !== 0) throw new LoginFailure(result.code === CLI_MISSING ? "cli_missing" : "rejected");
    report({ login_id: login.login_id, kind: "succeeded" });
  };

  // デバイスの形。URL とコードが出たら知らせ、終わるまで（10 分まで）待つ
  const device = async (login: MachineAuthLogin): Promise<void> => {
    const name = `nd-auth-${login.login_id}`;
    const proc = deps.stream(await args(["login", login.kind], name));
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
        report({ login_id: login.login_id, kind: "waiting", url, user_code: code, public_key: null });
      }
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill();
      void deps.docker(["rm", "--force", name], { timeoutMs: STEP_MS }).catch(() => undefined);
    }, LOGIN_MS);
    let code: number;
    try {
      code = await proc.exited;
    } catch (error) {
      throw new LoginFailure(isErrno(error, "ENOENT") ? "cli_missing" : "cli_failed");
    } finally {
      clearTimeout(timer);
    }
    if (timedOut) throw new LoginFailure("expired");
    if (code === CLI_MISSING) throw new LoginFailure("cli_missing");
    if (code !== 0 || !waiting) throw new LoginFailure("cli_failed");
    report({ login_id: login.login_id, kind: "succeeded" });
  };

  const handle = async (login: MachineAuthLogin): Promise<void> => {
    try {
      if (login.kind === "claude") {
        if (login.state === "sent") await claudeCode(login);
        else if (login.name === null) throw new LoginFailure("cli_failed");
        else await claudeUrl(login, login.name);
      } else if (login.state === "requested") {
        await device(login);
      } else {
        throw new LoginFailure("cli_failed");
      }
    } catch (error) {
      if (!(error instanceof LoginFailure)) deps.onProblem("ndf_auth_error");
      fail(login.login_id, error instanceof LoginFailure ? error.problem : "cli_failed");
      return;
    }
    // 1 段目のほかは、終わったら状態を読み直す
    if (!(login.kind === "claude" && login.state === "requested")) await readStatuses(true);
  };

  const track = (task: Promise<void>): void => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };

  return {
    accept: (logins) => {
      const nowMs = deps.now();
      for (const [id, held] of keys) if (nowMs >= held.until) keys.delete(id);
      for (const login of logins) {
        const key = `${login.login_id}#${login.state}`;
        if (working.has(key) || pending.some((r) => r.login_id === login.login_id && (r.kind === "failed" || r.kind === "succeeded" || (login.state === "requested" ? r.kind === "waiting" : r.kind === "received")))) continue;
        working.add(key);
        track(handle(login).finally(() => working.delete(key)));
      }
    },
    reports: () => pending,
    statuses: () => statuses,
    sent: (reports, sentStatuses) => {
      pending = pending.filter((r) => !reports.includes(r));
      if (sentStatuses !== undefined && sentStatuses === statuses) statuses = undefined;
    },
    refresh: () => {
      if (statusAt === null || deps.now() - statusAt >= STATUS_INTERVAL_MS) track(readStatuses(false));
    },
    idle: async () => {
      while (tasks.size > 0) await Promise.all([...tasks]);
    },
  };
}
