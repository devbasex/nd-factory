import { access, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, join, relative, isAbsolute } from "node:path";
import { capacity } from "@nd-factory/contracts/capacity";
import {
  machineProblem,
  type RegistrationClaimRequest,
  registrationClaimResponse,
  registrationConfirmResponse,
  type RegistrationConfirmResponse,
  RUNTIME_VERSION_HEADER,
} from "@nd-factory/contracts/machine-endpoint";
import type { MachineOs } from "@nd-factory/contracts/rows/local";
import { registrationCode } from "@nd-factory/contracts/tokens";
import { displayVersion } from "@nd-factory/contracts/version";
import { createClock } from "@nd-factory/core/clock";
import { createDpopProof } from "@nd-factory/core/dpop";
import { newIdempotencyKey, newTokenSecret } from "@nd-factory/core/ids";
import { verifyResponse } from "@nd-factory/core/response-signature";
import type { JWK } from "jose";
import { installBundledNode, nodePlatformOf, switchBundledNode } from "./bundled-node.ts";
import { REQUEST_NONCE_HEADER } from "./client.ts";
import { installCommand } from "./install.ts";
import type { Io } from "./io.ts";
import { initCommand, machineIdOf, type KeysDeps } from "./keys.ts";
import { type NodeEnv, RUNNING_NODE } from "./node-switch.ts";
import { KEY_FILES, loadSigner } from "./keystore.ts";
import { refusesForOwnService } from "./own-service.ts";
import { acceptsDistributionKey, parseApi, sendFirstHeartbeat, type RegisterDeps } from "./register.ts";
import { blockedByPc, type SetupCheckDeps } from "./setup-checks.ts";
import { readState, STATE_FILE, writeState, type RuntimeState } from "./state.ts";
import { confirmServiceReached } from "./status.ts";

// `setup`: フロントに出たコマンド 1 つで、端末キー・登録・常駐サービスまでを終える（machine-setup.md の「コマンド 1 つの登録」）。
// 登録先のアカウントを出し、フロントにだけ出ている確認コードを打ってもらう。確認コードの値は端末に出さない。
// token を受けるまでは常駐サービスを入れず、やめたときは、この回に作ったキーと配布物を消す。
// 登録コード・確認コード・token はログにも表示にも出さない

export type SetupOptions = {
  api: string;
  code: string;
  distributionKey?: string;
  /** マシンの名前（既定はホスト名） */
  name: string;
  /** 端末キーをファイルに置く（画面ログインの無い常駐で使うとき。#1129）。省くと OS の鍵の保管庫を選ぶ */
  keyStorage?: "file";
};

export type SetupDeps = RegisterDeps &
  KeysDeps & {
    /** 動いている Node.js の版（テストが差し替える） */
    nodeVersion?: string;
    /** WSL2 かを見るためのファイル（既定 /proc/version） */
    procVersion?: string;
    /** 常駐サービスを入れる（テストが差し替える）。既定は install */
    install?: (io: Io) => Promise<number>;
    /** 束ねた同梱の Node.js の版と CPU（テストが差し替える） */
    node?: NodeEnv;
    /** PC の条件を調べる部品（テストが差し替える） */
    checks?: SetupCheckDeps;
  };

/** setup が求める Node.js の最小の版（配布物は Node.js 24 向けに束ねる） */
const NODE_MAJOR_MIN = 24;

const PROC_VERSION = "/proc/version";

const systemClock = createClock();

/** 打ち方と引数を確かめ、接続先を返す。誤りがあれば、理由を出して null */
function checkedApi(opts: SetupOptions, io: Io): string | null {
  if (!io.interactive) {
    io.err("setup は人がターミナルで実行するコマンドです。標準入力がターミナルでないので進みません。何も変更していません");
    return null;
  }
  const api = parseApi(opts.api);
  if (api === null) {
    io.err("接続先は https の URL で指定してください（--api）。フロントのコマンドをそのままコピーしてください");
    return null;
  }
  if (!registrationCode.safeParse(opts.code).success) {
    io.err("登録コードの形が違います（--code）。フロントのコマンドをそのままコピーしてください");
    return null;
  }
  return acceptsDistributionKey(opts.distributionKey, io) ? api : null;
}

type Created = { key: boolean; dir: boolean };

/** 端末キーが無ければ作る。`created` はこの回に作ったもので、やめたときに消す。作れなければ終了コード */
async function prepareKey(dir: string, before: RuntimeState | null, keyStorage: SetupOptions["keyStorage"], io: Io, deps: SetupDeps): Promise<{ state: RuntimeState; created: Created } | { code: number }> {
  if (before?.key_jwk !== undefined && before.key_storage !== undefined) {
    if (keyStorage !== undefined && before.key_storage !== keyStorage) {
      io.err(`このPCの端末キーは ${before.key_storage} にあります。何も変更していません`);
      io.err("キーをファイルに置き直すには、フロントで登録を解除し、uninstall --purge を実行してから、このコマンドをもう一度実行してください");
      return { code: 1 };
    }
    return { state: before, created: { key: false, dir: false } };
  }
  const created = { key: true, dir: !(await exists(dir)) };
  const quiet: Io = { ...io, out: () => {} };
  const code = await initCommand(dir, { newKey: false, force: false, ...(keyStorage === undefined ? {} : { keyStorage }) }, quiet, deps);
  if (code !== 0) return { code };
  const state = await readState(dir);
  if (state?.key_jwk === undefined || state.key_storage === undefined) throw new Error("端末キーを作成できませんでした");
  io.out(`端末キーを作成しました（保管庫: ${state.key_storage}）。秘密鍵はこのPCの外に出ません`);
  return { state, created };
}

type Sender = ReturnType<typeof registrationSender>;

/** 登録を申し込み、登録先のアカウントを出す。進めなければ、理由を出して false */
async function claimRegistration(sender: Sender, body: RegistrationClaimRequest, api: string, io: Io): Promise<boolean> {
  const found = await sender("registrations/create", body);
  if (!found.ok) {
    io.err(found.message);
    return false;
  }
  const claim = registrationClaimResponse.safeParse(found.body);
  if (!claim.success) {
    io.err("接続先の応答の形が違います。nd ランタイムをフロントのコマンドで取得し直してください");
    return false;
  }
  const account = claim.data.account === "" ? "、表示名が未設定の" : ` ${claim.data.account} さんの`;
  io.out("");
  io.out(`このPCを${account}アカウントに${claim.data.update ? "登録し直します（更新）" : "登録します"}。接続先: ${api}`);
  io.out("登録すると、このアカウントのフロントから、このPCでコンテナの起動とコマンドの実行ができるようになります");
  io.out("続けて、常駐サービスをインストールします（管理者の権限は使いません）。このPCの Claude Code の設定には何も追加しません");
  io.out("自分で始めた登録でなければ、何も入力せずに Enter を押してキャンセルしてください");
  return true;
}

/** 確認コードを聞いて送り、サーバーが認めた結果を返す。打ち間違いは聞き直す。やめたか、進めなければ、理由を出して null */
async function confirmRegistration(sender: Sender, io: Io): Promise<Exclude<RegistrationConfirmResponse, { result: "declined" }> | null> {
  for (;;) {
    const answer = (await io.ask("フロントに出ている 6 桁の確認コードを入力してください: ")).trim();
    if (answer === "" || ["n", "no"].includes(answer.toLowerCase())) {
      await sender("registration_confirmations/create", { confirm_code: null });
      io.out("キャンセルしました。登録していません");
      return null;
    }
    if (!/^\d{6}$/.test(answer)) {
      io.err("確認コードは 6 桁の数字です");
      continue;
    }
    const sent = await sender("registration_confirmations/create", { confirm_code: answer });
    if (sent.ok) {
      const result = registrationConfirmResponse.safeParse(sent.body);
      if (result.success && result.data.result !== "declined") return result.data;
      io.err("接続先の応答の形が違います。フロントで登録をやり直してください");
      return null;
    }
    if (sent.reason !== "confirm_code_mismatch") {
      io.err(sent.message);
      return null;
    }
    io.err(`確認コードが違います（あと ${sent.attemptsLeft ?? 0} 回）`);
  }
}

/** 足りないものがあるか、常駐を自分で管理している PC なら、理由を出して true */
async function refusesHere(dir: string, io: Io, deps: SetupDeps): Promise<boolean> {
  const missing = missingPrerequisites(io, deps);
  if (missing.length > 0) {
    for (const line of missing) io.err(line);
    io.err("直してから、フロントのコマンドをもう一度実行してください。何も変更していません");
    return true;
  }
  return await refusesForOwnService(io, dir, "setup");
}

/** 登録コードと同じアカウントに登録済みなら、そのマシンの ID（登録していなければ undefined）。別のアカウントに登録済みなら、理由を出して null */
function existingMachine(before: RuntimeState | null, code: string, io: Io): { id: string | undefined } | null {
  const owner = code.slice("ndfr_".length).split(".")[0];
  const registeredOwner = before?.token?.slice("ndfm_".length).split(".")[0];
  if (registeredOwner === undefined) return { id: undefined };
  if (registeredOwner !== owner) {
    io.err("このPCは、別のアカウントに登録されています。何も変更していません");
    io.err("登録し直すには、前のアカウントのフロントで登録を解除してから、uninstall --purge を実行してください");
    return null;
  }
  return { id: machineIdOf(before ?? {}) };
}

/** 登録の申し込みの中身 */
function claimOf(name: string, state: RuntimeState, existingMachineId: string | undefined, os: MachineOs): RegistrationClaimRequest {
  return {
    name: name.slice(0, 64) || "machine",
    os,
    key_storage: state.key_storage ?? "file",
    registration_jwk: state.key_jwk ?? {},
    ...(existingMachineId === undefined ? {} : { existing_machine_id: existingMachineId }),
  };
}

/** 受けた token で最初のハートビートを送り、登録を終える。終了コードを返す */
async function finishRegistration(dir: string, state: RuntimeState, target: Parameters<typeof sendFirstHeartbeat>[2], io: Io, deps: SetupDeps): Promise<number> {
  const heartbeat = await sendFirstHeartbeat(dir, state, target, io, deps);
  if (heartbeat.code !== 0) return heartbeat.code;
  // 登録先のアカウントを見て確認コードを打ったので、会話ログを送ってよい
  const { send_declined: _declined, ...rest } = (await readState(dir)) ?? heartbeat.pending;
  await writeState(dir, rest);
  io.out("登録しました");
  return 0;
}

/** 登録の後に、同梱の Node.js を置いて常駐サービスを入れる。終了コードを返す */
async function installService(dir: string, io: Io, deps: SetupDeps): Promise<number> {
  if (!(await placeBundledNode(dir, io, deps))) {
    io.err("登録は完了しています。フロントのコマンドをもう一度実行してください");
    return 1;
  }
  // 起こした常駐から要求が届くまで確かめる。届かなければ終わったと言わない（#1129）
  const install = deps.install ?? ((target: Io) => installCommand({ yes: true }, target, { confirmReached: (stateDir, sinceMs) => confirmServiceReached(stateDir, sinceMs, target) }));
  const installed = await install(io);
  if (installed !== 0) {
    io.err("登録は完了しています。上の表示に従って直し、install を実行してください");
    return installed;
  }
  io.out("終わりました。フロントに戻ってください");
  return 0;
}

export async function setupCommand(dir: string, opts: SetupOptions, io: Io, deps: SetupDeps): Promise<number> {
  const api = checkedApi(opts, io);
  if (api === null) return 2;
  if (await refusesHere(dir, io, deps)) return 1;

  const before = await readState(dir);
  const existing = existingMachine(before, opts.code, io);
  if (existing === null) return 1;
  // 止まっても PC に何も残さないよう、端末キーを作る前に調べる
  const os = await osOf(io, deps);
  if (await blockedByPc(dir, io, os, deps.procVersion ?? PROC_VERSION, deps.checks)) return 1;

  const prepared = await prepareKey(dir, before, opts.keyStorage, io, deps);
  if ("code" in prepared) return prepared.code;
  const { state, created } = prepared;

  const sender = registrationSender(dir, api, opts, state, deps);
  const claimed = await claimRegistration(sender, claimOf(opts.name, state, existing.id, os), api, io);
  const confirmed = claimed ? await confirmRegistration(sender, io) : null;
  if (confirmed === null) {
    await removeCreated(dir, created, io);
    return 1;
  }
  if (confirmed.result === "registered") {
    const code = await finishRegistration(dir, state, { api, token: confirmed.token, ...(opts.distributionKey === undefined ? {} : { distributionKey: opts.distributionKey }) }, io, deps);
    if (code !== 0) return code;
  } else {
    io.out("登録済みの PC です。常駐サービスをインストールし直します");
  }
  return await installService(dir, io, deps);
}

/**
 * nd-setup.sh が取って SHA-256 を確かめた Node.js の配布物（環境変数 ND_RUNTIME_NODE_ARCHIVE）を、状態ディレクトリに置く（#1718）。
 * nd-setup.sh から打たれていなければ何もしない。置けなければ理由を出して false（nd-setup.sh の Node.js は終われば消えるので、それを常駐に書かない）
 */
async function placeBundledNode(dir: string, io: Io, deps: SetupDeps): Promise<boolean> {
  const archive = io.env.ND_RUNTIME_NODE_ARCHIVE;
  if (archive === undefined || archive === "") return true;
  const { dist, arch } = deps.node ?? RUNNING_NODE;
  const platform = nodePlatformOf(io.platform, arch);
  const placed = dist === null || platform === null ? null : await installBundledNode(dir, dist, platform, { archive }, io);
  if (dist === null || placed?.ok !== true) {
    io.err(`同梱の Node.js を置けませんでした（${placed === null ? "unsupported" : placed.ok ? "" : placed.reason}）`);
    return false;
  }
  await switchBundledNode(dir, dist.version);
  return true;
}

/** 足りないもの（Node.js の版）と直し方。足りていれば空 */
function missingPrerequisites(io: Io, deps: SetupDeps): string[] {
  const lines: string[] = [];
  const major = Number((deps.nodeVersion ?? process.versions.node).split(".")[0]);
  if (io.platform !== "darwin" && io.platform !== "linux") return [`この OS では動きません: ${io.platform}。macOS・Linux・Windows の WSL2 で実行してください`];
  if (!Number.isFinite(major) || major < NODE_MAJOR_MIN) {
    lines.push(`この Node.js（${deps.nodeVersion ?? process.versions.node}）では動きません。フロントに出たコマンドをそのまま実行してください（決まったバージョンの Node.js を一緒に取ります）`);
  }
  return lines;
}

async function osOf(io: Io, deps: SetupDeps): Promise<MachineOs> {
  if (io.platform === "darwin") return "macos";
  if (io.env.WSL_DISTRO_NAME !== undefined || io.env.WSL_INTEROP !== undefined) return "wsl";
  const version = await readFile(deps.procVersion ?? PROC_VERSION, "utf8").catch(() => "");
  return /microsoft/i.test(version) ? "wsl" : "linux";
}

async function exists(path: string): Promise<boolean> {
  return await access(path).then(
    () => true,
    () => false,
  );
}

/** この回に作った端末キーと状態のファイルを消し、打った配布物を消す（状態ディレクトリの写しは消さない） */
async function removeCreated(dir: string, created: Created, io: Io): Promise<void> {
  if (created.key) {
    for (const file of [...Object.values(KEY_FILES), STATE_FILE]) await rm(join(dir, file), { force: true });
    if (created.dir) await rmdir(dir).catch(() => {});
  }
  const script = io.scriptPath;
  const inside = relative(dir, script);
  if (script !== "" && (inside.startsWith("..") || isAbsolute(inside))) {
    await rm(script, { force: true });
    io.out(`作成したキーと、実行した配布物（${script}）を削除しました`);
  } else if (created.key) {
    io.out(`作成したキーを削除しました（${dirname(join(dir, STATE_FILE))}）`);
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
      return { ok: false, reason: "network", message: "接続先へ送れませんでした。接続を確認して、フロントのコマンドをもう一度実行してください" };
    }
    const received = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
    const verdict = await verifyResponse({ url, requestNonce, status: response.status, body: received, header: (name) => response.headers.get(name) }, trust, now());
    if (verdict.ok) trust = verdict.trust;
    else if (trust !== null || verdict.reason !== "unsigned") return { ok: false, reason: "response_unverified", message: "応答の署名を検証できませんでした。フロントのコマンドをそのままコピーしたかを確認してください" };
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
  if (status === 426 && outdated.success && outdated.data.status === 426) return `nd ランタイムが古いです（必要なバージョン ${displayVersion(outdated.data.min_version)}）。フロントのコマンドをもう一度実行してください`;
  if (reason === "registration_closed") return "この登録コードは使えません（期限切れか使用済み）。フロントで「再発行」を押し、新しいコマンドを実行してください";
  if (reason === "registration_invalid" && typeof json === "object" && json !== null && (json as Record<string, unknown>)["detail"] === "clock_skew") return "PC の時計がずれています。時計を合わせてもう一度実行してください";
  if (reason === "registration_invalid") return "この登録コードは使えません。フロントに出たコマンドをそのままコピーしてください";
  if (reason === "machine_limit_reached") {
    const over = capacity.safeParse(typeof json === "object" && json !== null ? (json as Record<string, unknown>)["capacity"] : undefined);
    return `登録できる PC の数の上限です${over.success ? `（今 ${over.data.now} 台、上限 ${over.data.limit} 台）` : ""}。使っていない PC の登録をフロントで解除してください`;
  }
  if (reason === "machine_key_retired") return "このPCの端末キーは停止されています。uninstall --purge を実行してから登録し直してください";
  return `登録を受け付けられませんでした（${status} ${reason}）。フロントで登録をやり直してください`;
}
