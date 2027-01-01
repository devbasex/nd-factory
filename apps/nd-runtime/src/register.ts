import { rm } from "node:fs/promises";
import { join } from "node:path";
import { heartbeatRequest, heartbeatResponse } from "@nd-factory/contracts/machine-endpoint";
import { machineToken } from "@nd-factory/contracts/tokens";
import type { Readable } from "node:stream";
import { REREGISTER_FLAG_FILE, SEND_AT_FILE, sendSigned, type ClientContext } from "./client.ts";
import { removeDetachRecord } from "./detach-record.ts";
import { machineIdOf } from "./keys.ts";
import { STOP_FILE } from "./pc-stops.ts";
import type { Io } from "./io.ts";
import { loadSigner, type KeyDeps } from "./keystore.ts";
import { RECEIPTS_FILE } from "./release-receipts.ts";
import { readState, writeFileAtomic, writeState, type RuntimeState } from "./state.ts";

// `register`: フロントで発行した登録の token を標準入力で受け、最初のハートビートを送って登録を終える

export type RegisterOptions = {
  /** 接続先（API の origin） */
  api: string;
  /** 応答の署名の検証で固定する配布キーのフィンガープリント（`--distribution-key`） */
  distributionKey?: string;
  /** 持ち主の確認に同意して続ける（標準入力が端末でないとき、確認を取れないため） */
  yes?: boolean;
};

export type RegisterDeps = KeyDeps & {
  /** 自分の版（ヘッダ `ND-Runtime-Version` の値） */
  version: string;
  fetch?: typeof fetch;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

/** 配布キーのフィンガープリント（省ける）の形が正しいか。違えば、理由を出して false */
export function acceptsDistributionKey(key: string | undefined, io: Io): boolean {
  if (key === undefined || /^[A-Za-z0-9_-]{43}$/.test(key)) return true;
  io.err("配布キーのフィンガープリントの形が違います（--distribution-key）。フロントのコマンドをそのままコピーしてください");
  return false;
}

export async function registerCommand(dir: string, opts: RegisterOptions, io: Io, deps: RegisterDeps): Promise<number> {
  const state = await readState(dir);
  if (state?.key_jwk === undefined || state.key_storage === undefined) {
    io.err("端末キーがありません。先に init を実行してください");
    return 1;
  }
  const api = parseApi(opts.api);
  if (api === null) {
    io.err("接続先は https の URL で指定してください（--api）");
    return 2;
  }
  if (!acceptsDistributionKey(opts.distributionKey, io)) return 2;
  io.out(`接続先: ${api}`);
  if (io.interactive) {
    const answer = (await io.ask("この接続先へ登録トークンを送ります。続けますか？ [y/N] ")).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.err("キャンセルしました");
      return 1;
    }
  }

  if (io.interactive) io.out("登録トークンを貼り付けてください（表示されません）:");
  const token = (await readSecretLine(io.stdin)).trim();
  if (!machineToken.safeParse(token).success) {
    io.err("登録トークンの形式が違います");
    return 2;
  }

  const sent = await sendFirstHeartbeat(dir, state, { api, token, ...(opts.distributionKey === undefined ? {} : { distributionKey: opts.distributionKey }) }, io, deps);
  if (sent.code !== 0) return sent.code;
  const { pending, owner } = sent;
  io.out("登録しました");
  if (owner !== undefined) io.out(`このPCの Claude Code の会話ログをフロントで読めるのは ${owner} さんだけです`);
  const proceed = opts.yes === true || (io.interactive && isYes(await io.ask("続けますか？ [y/N] ")));
  const latest = (await readState(dir)) ?? pending;
  if (!proceed) {
    await writeState(dir, { ...latest, send_declined: true });
    io.out("会話ログを送らない設定にしました。送るには、--yes を付けて register をもう一度実行してください");
    return 0;
  }
  const { send_declined: _declined, ...rest } = latest;
  await writeState(dir, rest);
  io.out("続けて、install を実行して常駐サービスとしてインストールしてください");
  return 0;
}

/**
 * 受けた token を状態へ書き、最初のハートビートを送る（`register` と `setup` が使う）。会話ログを送らない印を立てたまま書くので、
 * 送ってよいかは呼び手が決めて印を外す。失敗は表示して、0 でない終了コードを返す
 */
export async function sendFirstHeartbeat(
  dir: string,
  state: RuntimeState,
  target: { api: string; token: string; distributionKey?: string },
  io: Io,
  deps: RegisterDeps,
): Promise<{ code: 0; pending: RuntimeState; owner: string | undefined } | { code: 1 | 4 }> {
  const { api, token } = target;
  if (state.key_jwk === undefined || state.key_storage === undefined) throw new Error("端末キーがありません");
  // 持ち主を表示して利用者が続けると答えるまで、会話ログを送らない印を立てておく（通信の失敗・確認中の中断でも送れる状態にしない）
  const pending = { ...state, api, token, machine_state: "pending" as const, send_declined: true };
  // 配布キーの固定は登録ごとにやり直す（古い配布キーが漏れたときに、登録し直せば抜けられる）
  delete pending.response_trust;
  delete pending.response_unverified;
  if (target.distributionKey !== undefined) pending.response_trust = { key: target.distributionKey };
  delete pending.server_nonce;
  delete pending.socket_url;
  // マシンの ID は今回受けた token から取り直す（前の登録の ID を引き継がない）
  delete pending.machine_id;
  const machineId = machineIdOf(pending);
  if (machineId !== undefined) pending.machine_id = machineId;
  // 受けた通し番号も登録ごとに数え直す。別の設置の番号とは比べられない
  await rm(join(dir, RECEIPTS_FILE), { force: true });
  await writeState(dir, pending);
  // 登録の直後の最初のハートビートを待たずに送れるよう、送る時刻のファイルを空で作る
  await writeFileAtomic(join(dir, SEND_AT_FILE), "", 0o600);
  await rm(join(dir, REREGISTER_FLAG_FILE), { force: true });
  // 前の登録を解除されて止めた印と、前の登録の切り離しの控えは、新しい登録に引き継がない
  if (state.machine_state === "deleted" || state.machine_id !== machineId) {
    await rm(join(dir, STOP_FILE), { force: true });
    await removeDetachRecord(dir);
  }

  const body = heartbeatRequest.parse({
    sessions: [],
    paused: false,
    collector: "not_used",
    no_organizer: true,
    rejected_sessions: 0,
    key_storage: state.key_storage,
    registration_jwk: state.key_jwk,
  });
  const ctx: ClientContext = {
    dir,
    version: deps.version,
    signer: loadSigner(state.key_storage, dir, deps),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.nowMs === undefined ? {} : { nowMs: deps.nowMs }),
    ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
  };
  // 断られても、ここでは何もしない: 下の分岐が、ほかの送れなかった理由と並べて、理由と次にすることを出して終わる
  const result = await sendSigned("heartbeats/create", body, ctx, () => undefined);

  switch (result.kind) {
    case "ok":
      break;
    case "outdated":
      io.err(`nd ランタイムを更新してください（必要なバージョン ${result.outdated}）`);
      return { code: 4 };
    case "stopped":
    case "rejected":
      io.err(
        result.kind === "stopped" && result.reason === "clock_skew"
          ? "PC の時計がずれています。時計を合わせてもう一度実行してください"
          : `登録を受け付けられませんでした（${result.status} ${result.reason}）。フロントで登録し直してください`,
      );
      return { code: 1 };
    case "limited":
      io.err(`送る量の上限に達しています（${result.limited}）。しばらくしてからもう一度実行してください`);
      return { code: 1 };
    case "retry":
      if (result.reason === "response_unverified") {
        io.err("応答の署名を検証できませんでした。フロントのコマンドをそのままコピーしたかを確認して、もう一度実行してください");
        return { code: 1 };
      }
      io.err(`接続先へ送れませんでした（${result.reason}）。接続を確認して、もう一度実行してください`);
      return { code: 1 };
  }

  const parsed = heartbeatResponse.safeParse(result.body);
  return { code: 0, pending, owner: parsed.success ? parsed.data.owner_name : undefined };
}

/** 標準入力から 1 行を読む。端末なら入力を表示しない */
export async function readSecretLine(input: Readable & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown }): Promise<string> {
  const hidden = input.isTTY === true && typeof input.setRawMode === "function";
  return await new Promise<string>((resolve, reject) => {
    let line = "";
    // 終わり方（改行・入力の終わり・誤り・Ctrl+C）によらず、リスナーを外し、端末を戻し、読み取りを止める
    const cleanup = (): void => {
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
      if (hidden) input.setRawMode?.(false);
      input.pause();
    };
    const finish = (value: string): void => {
      cleanup();
      resolve(value);
    };
    const fail = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      const text = chunk.toString();
      for (const ch of text) {
        if (ch === "\n" || ch === "\r") return finish(line);
        if (hidden && ch === "\u0003") return fail(new Error("中断されました"));
        if (hidden && (ch === "\u007f" || ch === "\b")) line = line.slice(0, -1);
        else line += ch;
      }
    };
    const onEnd = (): void => finish(line);
    const onError = (error: Error): void => fail(error);
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("error", onError);
    if (hidden) input.setRawMode?.(true);
    input.resume();
  });
}

function isYes(answer: string): boolean {
  return ["y", "yes"].includes(answer.trim().toLowerCase());
}

/** https の URL の origin を返す。手元の試験のために、ループバックだけ http を許す */
export function parseApi(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
  return url.origin;
}
