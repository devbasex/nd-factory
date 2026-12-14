import { access, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import {
  machineProblem,
  type RegistrationClaimRequest,
  registrationClaimResponse,
  registrationConfirmResponse,
  RUNTIME_VERSION_HEADER,
} from "@nd-factory/contracts/machine-endpoint";
import type { MachineOs } from "@nd-factory/contracts/rows/local";
import { registrationCode } from "@nd-factory/contracts/tokens";
import { createClock } from "@nd-factory/core/clock";
import { createDpopProof } from "@nd-factory/core/dpop";
import { newIdempotencyKey, newTokenSecret } from "@nd-factory/core/ids";
import { verifyResponse } from "@nd-factory/core/response-signature";
import type { JWK } from "jose";
import { REQUEST_NONCE_HEADER } from "./client.ts";
import { hookInstallCommand } from "./hook.ts";
import { installCommand } from "./install.ts";
import type { Io } from "./io.ts";
import { initCommand, machineIdOf, type KeysDeps } from "./keys.ts";
import { KEY_FILES, loadSigner } from "./keystore.ts";
import { parseApi, sendFirstHeartbeat, type RegisterDeps } from "./register.ts";
import { readState, STATE_FILE, writeState, type RuntimeState } from "./state.ts";

// `setup`: 画面に出たコマンド 1 つで、端末キー・登録・常駐サービス・hook までを終える（machines.md の「コマンド 1 つの登録」）。
// 登録先のアカウントを出し、画面にだけ出ている確認コードを打ってもらう。確認コードの値は端末に出さない。
// token を受けるまでは常駐サービスも hook も入れず、やめたときは、この回に作ったキーと配布物を消す。
// 登録コード・確認コード・token はログにも表示にも出さない

export type SetupOptions = {
  api: string;
  code: string;
  distributionKey?: string;
  /** マシンの名前（既定はホスト名） */
  name: string;
};

export type SetupDeps = RegisterDeps &
  KeysDeps & {
    /** 動いている Node.js の版（テストが差し替える） */
    nodeVersion?: string;
    /** WSL2 かを見るためのファイル（既定 /proc/version） */
    procVersion?: string;
    /** 常駐サービスと hook を入れる（テストが差し替える）。既定は install と hook-install */
    install?: (io: Io) => Promise<number>;
  };

/** setup が求める Node.js の最小の版（配布物は Node.js 24 向けに束ねる） */
const NODE_MAJOR_MIN = 24;

const systemClock = createClock();

export async function setupCommand(dir: string, opts: SetupOptions, io: Io, deps: SetupDeps): Promise<number> {
  if (!io.interactive) {
    io.err("setup は人が端末で打つコマンドです。標準入力が端末でないので進みません。何も変えていません");
    return 2;
  }
  const api = parseApi(opts.api);
  if (api === null) {
    io.err("接続先は https の URL で指定してください（--api）。画面のコマンドをそのまま写してください");
    return 2;
  }
  if (!registrationCode.safeParse(opts.code).success) {
    io.err("登録コードの形が違います（--code）。画面のコマンドをそのまま写してください");
    return 2;
  }
  if (opts.distributionKey !== undefined && !/^[A-Za-z0-9_-]{43}$/.test(opts.distributionKey)) {
    io.err("配布キーのフィンガープリントの形が違います（--distribution-key）。画面のコマンドをそのまま写してください");
    return 2;
  }
  const missing = await missingPrerequisites(io, deps);
  if (missing.length > 0) {
    for (const line of missing) io.err(line);
    io.err("直してから、画面のコマンドをもう一度打ってください。何も変えていません");
    return 1;
  }

  const before = await readState(dir);
  const owner = opts.code.slice("ndfr_".length).split(".")[0];
  const registeredOwner = before?.token?.slice("ndfm_".length).split(".")[0];
  if (registeredOwner !== undefined && registeredOwner !== owner) {
    io.err("このマシンは、別のアカウントに登録されています。何も変えていません");
    io.err("登録し直すには、前のアカウントの画面で登録を解除してから、uninstall --purge を打ってください");
    return 1;
  }
  const existingMachineId = registeredOwner === undefined ? undefined : machineIdOf(before ?? { extra_config_dirs: [] });

  // 端末キーが無ければ作る。この回に作ったものは、やめたときに消す
  const created = { key: false, dir: false };
  let state = before;
  if (state?.key_jwk === undefined || state.key_storage === undefined) {
    created.dir = !(await exists(dir));
    const quiet: Io = { ...io, out: () => {} };
    const code = await initCommand(dir, { newKey: false, force: false }, quiet, deps);
    if (code !== 0) return code;
    created.key = true;
    state = await readState(dir);
    if (state?.key_jwk === undefined || state.key_storage === undefined) throw new Error("端末キーを作れませんでした");
    io.out(`端末キーを作りました（保管庫: ${state.key_storage}）。秘密鍵はこのマシンの外に出ません`);
  }
  const cleanup = async (): Promise<void> => {
    await removeCreated(dir, created, io);
  };

  const sender = registrationSender(dir, api, opts, state, deps);
  const claimBody: RegistrationClaimRequest = {
    name: opts.name.slice(0, 64) || "machine",
    os: await osOf(io, deps),
    key_storage: state.key_storage ?? "file",
    registration_jwk: state.key_jwk ?? {},
    ...(existingMachineId === undefined ? {} : { existing_machine_id: existingMachineId }),
  };
  const found = await sender("registrations/create", claimBody);
  if (!found.ok) {
    io.err(found.message);
    await cleanup();
    return 1;
  }
  const claim = registrationClaimResponse.safeParse(found.body);
  if (!claim.success) {
    io.err("接続先の応答の形が違います。nd ランタイムを画面のコマンドで取り直してください");
    await cleanup();
    return 1;
  }
  const account = claim.data.account === "" ? "（名前の無いアカウント）" : claim.data.account;
  io.out("");
  io.out(`このマシンを ${account} さんのアカウントに${claim.data.update ? "登録し直します（更新）" : "登録します"}。接続先: ${api}`);
  io.out("登録すると、このアカウントの画面から、このマシンでコンテナの起動とコマンドの実行ができるようになります");
  io.out("続けて、常駐サービスと Claude Code の hook を入れます（管理者の権限は使いません）。hook は、これから始める会話を画面へ送ります");
  io.out("自分で始めた登録でなければ、何も打たずに Enter を押してやめてください");

  for (;;) {
    const answer = (await io.ask("画面に出ている 6 桁の確認コードを打ってください: ")).trim();
    if (answer === "" || ["n", "no"].includes(answer.toLowerCase())) {
      await sender("registration_confirmations/create", { confirm_code: null });
      io.out("やめました。登録していません");
      await cleanup();
      return 1;
    }
    if (!/^\d{6}$/.test(answer)) {
      io.err("確認コードは 6 桁の数字です");
      continue;
    }
    const sent = await sender("registration_confirmations/create", { confirm_code: answer });
    if (!sent.ok) {
      if (sent.reason === "confirm_code_mismatch") {
        io.err(`確認コードが違います（あと ${sent.attemptsLeft ?? 0} 回）`);
        continue;
      }
      io.err(sent.message);
      await cleanup();
      return 1;
    }
    const result = registrationConfirmResponse.safeParse(sent.body);
    if (!result.success || result.data.result === "declined") {
      io.err("接続先の応答の形が違います。画面で登録をやり直してください");
      await cleanup();
      return 1;
    }
    if (result.data.result === "registered") {
      const heartbeat = await sendFirstHeartbeat(dir, state, { api, token: result.data.token, ...(opts.distributionKey === undefined ? {} : { distributionKey: opts.distributionKey }) }, io, deps);
      if (heartbeat.code !== 0) return heartbeat.code;
      // 登録先のアカウントを見て確認コードを打ったので、会話ログを送ってよい
      const { send_declined: _declined, ...rest } = (await readState(dir)) ?? heartbeat.pending;
      await writeState(dir, rest);
      io.out("登録しました");
    } else {
      io.out("登録済みのマシンです。常駐サービスと hook を入れ直します");
    }
    break;
  }

  const installed = await (deps.install ?? installAll)(io);
  if (installed !== 0) {
    io.err("登録は済んでいます。上の表示に従って直し、install と hook-install を打ってください");
    return installed;
  }
  io.out("終わりました。画面に戻ってください");
  return 0;
}

async function installAll(io: Io): Promise<number> {
  const service = await installCommand({ yes: true, configDirs: [] }, io);
  if (service !== 0) return service;
  return await hookInstallCommand(io);
}

/** 足りないもの（Node.js の版・tmux）と直し方。足りていれば空 */
async function missingPrerequisites(io: Io, deps: SetupDeps): Promise<string[]> {
  const lines: string[] = [];
  const major = Number((deps.nodeVersion ?? process.versions.node).split(".")[0]);
  const mac = io.platform === "darwin";
  if (io.platform !== "darwin" && io.platform !== "linux") return [`この OS では動きません: ${io.platform}。macOS・Linux・Windows の WSL2 で打ってください`];
  if (!Number.isFinite(major) || major < NODE_MAJOR_MIN) {
    lines.push(`Node.js ${NODE_MAJOR_MIN} 以上が要ります（今は ${deps.nodeVersion ?? process.versions.node}）。${mac ? "brew install node" : "https://nodejs.org/ の手順"} で入れてください`);
  }
  const tmux = await io.exec("tmux", ["-V"]).catch(() => null);
  if (tmux === null || tmux.code !== 0) lines.push(`tmux が要ります。${mac ? "brew install tmux" : "sudo apt install tmux"} などで入れてください`);
  return lines;
}

async function osOf(io: Io, deps: SetupDeps): Promise<MachineOs> {
  if (io.platform === "darwin") return "macos";
  if (io.env.WSL_DISTRO_NAME !== undefined || io.env.WSL_INTEROP !== undefined) return "wsl";
  const version = await readFile(deps.procVersion ?? "/proc/version", "utf8").catch(() => "");
  return /microsoft/i.test(version) ? "wsl" : "linux";
}

async function exists(path: string): Promise<boolean> {
  return await access(path).then(
    () => true,
    () => false,
  );
}

/** この回に作った端末キーと状態のファイルを消し、打った配布物を消す（状態ディレクトリの写しは消さない） */
async function removeCreated(dir: string, created: { key: boolean; dir: boolean }, io: Io): Promise<void> {
  if (created.key) {
    for (const file of [...Object.values(KEY_FILES), STATE_FILE]) await rm(join(dir, file), { force: true });
    if (created.dir) await rmdir(dir).catch(() => {});
  }
  const script = io.scriptPath;
  const inside = relative(dir, script);
  if (script !== "" && (inside.startsWith("..") || isAbsolute(inside))) {
    await rm(script, { force: true });
    io.out(`作ったキーと、打った配布物（${script}）を消しました`);
  } else if (created.key) {
    io.out(`作ったキーを消しました（${dirname(join(dir, STATE_FILE))}）`);
  }
}

type SendOutcome = { ok: true; body: unknown } | { ok: false; reason: string; attemptsLeft?: number; message: string };

/** 登録コードを Bearer に載せ、端末キーで署名した要求を送る。応答に署名する設置では、配布キーで応答を検証する */
function registrationSender(dir: string, api: string, opts: SetupOptions, state: RuntimeState, deps: SetupDeps) {
  // eslint-disable-next-line no-restricted-globals -- nd ランタイムの署名つきの要求は自分で再送の方針を持つ
  const doFetch = deps.fetch ?? fetch;
  const now = deps.nowMs ?? systemClock.epochMs;
  const signer = loadSigner(state.key_storage ?? "file", dir, deps);
  let trust = opts.distributionKey === undefined ? null : { key: opts.distributionKey };
  return async (route: "registrations/create" | "registration_confirmations/create", body: unknown): Promise<SendOutcome> => {
    const url = `${api}/v1/machine/${route}`;
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const requestNonce = newTokenSecret();
    const proof = await createDpopProof(
      { jwk: state.key_jwk as JWK, htm: "POST", htu: url, iat: Math.floor(now() / 1000), jti: newIdempotencyKey(systemClock), accessToken: opts.code, body: bytes, requestNonce },
      signer,
    );
    let response: Response;
    try {
      response = await doFetch(url, {
        method: "POST",
        redirect: "manual",
        headers: { authorization: `Bearer ${opts.code}`, dpop: proof, [REQUEST_NONCE_HEADER]: requestNonce, [RUNTIME_VERSION_HEADER]: deps.version, "content-type": "application/json" },
        body: bytes as Uint8Array<ArrayBuffer>,
      });
    } catch {
      return { ok: false, reason: "network", message: "接続先へ送れませんでした。接続を確かめて、画面のコマンドをもう一度打ってください" };
    }
    const received = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const verdict = await verifyResponse({ url, requestNonce, status: response.status, body: received, header: (name) => response.headers.get(name) }, trust, now());
    if (verdict.ok) trust = verdict.trust;
    else if (trust !== null || verdict.reason !== "unsigned") return { ok: false, reason: "response_unverified", message: "応答の署名を検証できませんでした。画面のコマンドをそのまま写したかを確かめてください" };
    let json: unknown = null;
    try {
      json = JSON.parse(new TextDecoder().decode(received));
    } catch {
      // 形の違う応答は下で扱う
    }
    if (response.status >= 200 && response.status < 300) return { ok: true, body: json };
    const record = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
    const reason = typeof record["reason"] === "string" ? record["reason"] : String(response.status);
    const attemptsLeft = typeof record["attempts_left"] === "number" ? record["attempts_left"] : undefined;
    return { ok: false, reason, ...(attemptsLeft === undefined ? {} : { attemptsLeft }), message: messageOf(response.status, reason, json) };
  };
}

function messageOf(status: number, reason: string, json: unknown): string {
  const outdated = machineProblem.safeParse(json);
  if (status === 426 && outdated.success && outdated.data.status === 426) return `nd ランタイムが古いです（必要な版 ${outdated.data.min_version}）。画面のコマンドをもう一度打ってください`;
  if (reason === "registration_closed") return "この登録コードは使えません（期限切れか使用済み）。画面で「再発行」を押し、新しいコマンドを打ってください";
  if (reason === "registration_invalid" && typeof json === "object" && json !== null && (json as Record<string, unknown>)["detail"] === "clock_skew") return "手元の時計がずれています。時計を合わせてもう一度打ってください";
  if (reason === "registration_invalid") return "この登録コードは使えません。画面に出たコマンドをそのまま写してください";
  if (reason === "machine_limit_reached") return "登録できるマシンの数の上限です。使っていないマシンの登録を画面で解除してください";
  if (reason === "machine_key_retired") return "このマシンの端末キーは止められています。uninstall --purge を打ってから登録し直してください";
  return `登録を受け付けられませんでした（${status} ${reason}）。画面で登録をやり直してください`;
}
