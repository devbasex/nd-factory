import { type AreaJobs, type DockerOperation, RPC_ERROR } from "@nd-factory/contracts/runtime-channel";
import type { AuthStep } from "@nd-factory/contracts/runtime-channel/auth";
import { type CommandOutcome, commandOutcome } from "@nd-factory/contracts/runtime-channel/command";
import { streamOpened, streamRead } from "@nd-factory/contracts/runtime-channel/editor";
import { AUTH_LOGIN_TTL_SECONDS, type AuthLoginProblem } from "@nd-factory/contracts/rows/local";
import { codeIn, type NdfResult, ndfResultOf, statusesOf, urlIn } from "../ndf-auth-outputs.ts";
import { RpcRefusal } from "../rpc-peer.ts";
import { isErrno } from "../state.ts";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";

// NDF の認証の仕事（docs/nd-factory/detail/machine-auth.md の「本体とコンテナの分け方」）。ログインの CLI を決めた操作で動かし、出力を読む。
// サービスとの受け渡し・ログインごとの鍵・期限は本体（../ndf-auths.ts）が持つ。認証コードは、記録にも失敗の理由にも書かない

type LoginJobs = Pick<AreaJobs<"auth">, "auth_login_url" | "auth_login_code" | "auth_device_open" | "auth_device_wait" | "auth_login_stop" | "auth_logout" | "read_auth_statuses">;

/** 操作の答えを待つ長さ。コマンドの上限（2 分）に、本体が相手を確かめてコンテナを用意する時間を足す */
const OPERATION_MS = 180_000;
/** CLI の出力の続きを待つ長さ。ログインの期限は本体が見て止めるので、それより長くする */
const OUTPUT_MS = AUTH_LOGIN_TTL_SECONDS * 1000 + OPERATION_MS;
/** URL か終わりを待つ長さ。本体が仕事 1 つを待つ長さより短くする */
const WAIT_MS = 60_000;
/** URL とコードを探す、出力の末尾の長さ */
const OUTPUT_TAIL_CHARS = 8_000;
/** CLI が無い（session.sh の終了コード） */
export const CLI_MISSING = 127;
/** 使うセッションが動いているので外せない（session.sh の終了コード） */
const ACCOUNT_IN_USE = 16;

const DONE: AuthStep = { problem: null, trouble: null };
const failed = (problem: AuthLoginProblem, trouble: string | null = null): AuthStep => ({ problem, trouble });
const MISMATCH = failed("ndf_mismatch", "ndf_result_mismatch");

/** 止まった NDF の結果を、フロントへ返す失敗の種類に分ける。種類と summary の文で見分け、当たらなければ cli_failed */
const STOPPED_PROBLEMS: readonly { kind: string; summary: RegExp; problem: AuthLoginProblem }[] = [
  { kind: "precondition", summary: /PATH に無い/, problem: "cli_missing" },
  { kind: "precondition", summary: /期限切れ/, problem: "expired" },
  { kind: "refused", summary: /ログインが通らなかった/, problem: "rejected" },
  { kind: "invalid", summary: /認可コード/, problem: "rejected" },
  { kind: "refused", summary: /が使っている/, problem: "account_in_use" },
];
/** 止まった NDF の結果を失敗にする。種類に分けられなければ、NDF の理由の種類を残す */
function stoppedStep({ kind, summary }: NdfResult): AuthStep {
  const known = STOPPED_PROBLEMS.find((p) => p.kind === kind && p.summary.test(summary));
  if (known !== undefined) return failed(known.problem);
  return failed("cli_failed", `ndf_stopped_${kind !== null && /^[a-z_]{1,64}$/.test(kind) ? kind : "unknown"}`);
}

/** コマンドを起こせなかったか、終わらなかった。Docker が無ければ cli_missing、ほかは cli_failed */
const unfinished = (code: unknown): AuthStep => failed(code === "ENOENT" ? "cli_missing" : "cli_failed");
const thrown = (error: unknown): AuthStep => unfinished(isErrno(error, "ENOENT") ? "ENOENT" : null);

/** 進んでいるデバイスの形のログイン */
type Device = {
  waiting: { url: string; user_code: string } | null;
  /** `waiting` を本体へ渡した */
  told: boolean;
  end: { code: number | null } | null;
  /** URL とコードが出たら解ける */
  readonly shown: Promise<void>;
  /** CLI が終わったら解ける */
  readonly over: Promise<void>;
  /** CLI とコンテナを止め、終わるのを待つ */
  stop(): Promise<void>;
};

/** デバイスの形のログインの CLI を起こし、出力を読み続ける。起こせなければ投げる */
async function openDevice(operate: SessionJobsDeps["operate"], target: Omit<Extract<DockerOperation, { name: "login_device_open" }>, "name">): Promise<Device> {
  const { stream_id } = streamOpened.parse(await operate({ name: "login_device_open", ...target }, OPERATION_MS));
  const close = async (): Promise<void> => void (await operate({ name: "session_stream_close", stream_id }, OPERATION_MS).catch(() => undefined));
  let show = (): void => undefined;
  const shown = new Promise<void>((resolve) => (show = resolve));
  let output = "";
  let pressed = false;
  const read = async (text: string): Promise<void> => {
    output = `${output}${text}`.slice(-OUTPUT_TAIL_CHARS);
    const url = urlIn(output);
    const user_code = codeIn(output);
    if (device.waiting === null && url !== null && user_code !== null) {
      device.waiting = { url, user_code };
      show();
    }
    // gh は、ブラウザーを開く前に Enter を待つ。開けないので、そのまま進める
    if (!pressed && /press enter/i.test(output)) {
      pressed = true;
      await operate({ name: "session_stream_write", stream_id, data: Buffer.from("\n").toString("base64"), end: false }, OPERATION_MS);
    }
  };
  const follow = async (): Promise<number | null> => {
    for (;;) {
      const { data, code } = streamRead.parse(await operate({ name: "session_stream_read", stream_id }, OUTPUT_MS));
      if (data === null) return code ?? null;
      await read(Buffer.from(data, "base64").toString("utf8"));
    }
  };
  const start = async (): Promise<void> => {
    const code = await follow().catch(() => null);
    device.end = { code };
    // 終わった実行の番号を空ける
    void close();
  };
  const device: Device = {
    waiting: null,
    told: false,
    end: null,
    shown,
    // 下の代入が済んでから読み始める
    over: Promise.resolve().then(start),
    stop: async () => {
      await close();
      await device.over;
    },
  };
  return device;
}

export function createLoginJobs(operate: SessionJobsDeps["operate"]): LoginJobs {
  /** 進んでいるログイン。終わりを本体へ渡したら忘れる */
  const devices = new Map<string, Device>();

  const outcomeOf = async (operation: DockerOperation): Promise<CommandOutcome> => commandOutcome.parse(await operate(operation, OPERATION_MS));

  /** 待ちのコンテナで `ndf relay account add` の 1 段を打ち、結果の JSON を読む。読めなければ、失敗の 1 段を返す */
  const runNdf = async (operation: Omit<Extract<DockerOperation, { name: "login_container_exec" }>, "name">): Promise<NdfResult | AuthStep> => {
    let outcome: CommandOutcome;
    try {
      outcome = await outcomeOf({ name: "login_container_exec", ...operation });
    } catch (error) {
      // 待ちのコンテナがもう無い（期限で終わった）と、本体が断る
      return error instanceof RpcRefusal && error.code === RPC_ERROR.invalidParams ? failed("expired") : thrown(error);
    }
    if ("error" in outcome) return unfinished(outcome.error);
    const { code, stdout, stderr } = outcome;
    // 相手を確かめてから打つまでの間に終わった
    if (code !== 0 && stdout.trim() === "" && /no such container|is not running/i.test(stderr)) return failed("expired");
    if (code === CLI_MISSING) return failed("cli_missing");
    const read = ndfResultOf(stdout);
    // 形か終了コードが食い違う
    return read === null || (read.status === "ok") !== (code === 0) ? MISMATCH : read;
  };

  return {
    // NDF は認可の URL を items に載せ、コードの入力を待って input_missing（終了コード 3）で止まる
    auth_login_url: async ({ login_id, account }) => {
      try {
        await operate({ name: "login_container_create", login_id }, OPERATION_MS);
      } catch (error) {
        return { ...thrown(error), url: null };
      }
      const read = await runNdf({ login_id, command: "claude-url", account });
      if ("problem" in read) return { ...read, url: null };
      if (read.status === "stopped" && read.kind !== "input_missing") return { ...stoppedStep(read), url: null };
      const [url] = read.urls;
      return url === undefined ? { ...MISMATCH, url: null } : { ...DONE, url };
    },
    // 違うコードは refused、待ちが無いか期限切れは precondition で止まる
    auth_login_code: async ({ login_id, account, code }) => {
      const read = await runNdf({ login_id, command: "claude-code", account, input: `${code}\n` });
      if ("problem" in read) return read;
      return read.status === "stopped" ? stoppedStep(read) : DONE;
    },
    auth_device_open: async ({ login_id, kind }) => {
      devices.set(login_id, await openDevice(operate, { login_id, kind }));
      return null;
    },
    auth_device_wait: async ({ login_id }) => {
      const device = devices.get(login_id);
      if (device === undefined) return { waiting: null, end: { code: null } };
      let timer: NodeJS.Timeout | undefined;
      const patience = new Promise<void>((resolve) => (timer = setTimeout(resolve, WAIT_MS)));
      await Promise.race([device.over, ...(device.told ? [] : [device.shown]), patience]);
      clearTimeout(timer);
      device.told = device.waiting !== null;
      if (device.end !== null) devices.delete(login_id);
      return { waiting: device.waiting, end: device.end };
    },
    auth_login_stop: async ({ login_id }) => {
      await devices.get(login_id)?.stop();
      await operate({ name: "login_container_remove", login_id }, OPERATION_MS);
      return null;
    },
    auth_logout: async ({ kind, account }) => {
      const outcome = await outcomeOf({ name: "auth_logout", kind, account }).catch((error: unknown) => thrown(error));
      if ("problem" in outcome) return outcome;
      if ("error" in outcome) return unfinished(outcome.error);
      if (outcome.code === 0) return DONE;
      return failed(outcome.code === ACCOUNT_IN_USE ? "account_in_use" : "cli_failed");
    },
    read_auth_statuses: async () => {
      const outcome = commandOutcome.nullable().parse(await operate({ name: "auth_status" }, OPERATION_MS));
      if (outcome !== null && "error" in outcome) throw new Error("認証の状態を読み終わりませんでした");
      return { statuses: outcome?.code === 0 ? statusesOf(outcome.stdout) : null };
    },
  };
}

// 認証コードは 1 回しか使えない。渡した後に答えを受けられなければ、通ったか分からないので、やり直さずに失敗とする
export const UNKNOWN_LOGIN_RESULTS: UnknownResults<"auth"> = { auth_login_code: failed("cli_failed", "ndf_login_result_unknown") };
