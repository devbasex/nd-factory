import { createClock } from "@nd-factory/core/clock";
import type { ClientContext } from "../client.ts";
import type { Io } from "../io.ts";
import { loadSigner } from "../keystore.ts";
import { openLog, type RuntimeLogger } from "../logs.ts";
import { access } from "node:fs/promises";
import { orMissing, type RuntimeState, updateState } from "../state.ts";
import type { RunDeps } from "./deps.ts";
import { createWaker, sleepFor, type Waker } from "./waker.ts";

// `run` の領域がどれも使うもの。時計・待ち・ログ・状態ディレクトリへの保存

const LOG_REPEAT_MS = 60_000;

/** 登録を終えた状態。送るのに要る値がそろっている */
export type RegisteredState = RuntimeState & Required<Pick<RuntimeState, "api" | "token" | "key_jwk" | "key_storage">>;

export const isRegistered = (state: RuntimeState | null): state is RegisteredState =>
  state?.api !== undefined && state.token !== undefined && state.key_jwk !== undefined && state.key_storage !== undefined;

type RunLog = (kind: string, fields?: Record<string, unknown>) => void;

export type RunBase = {
  readonly dir: string;
  readonly io: Io;
  readonly deps: RunDeps;
  /** 起動のときの状態 */
  readonly initial: RegisteredState;
  readonly machineId: string;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** 止める合図 */
  readonly signal: AbortSignal | undefined;
  readonly waker: Waker;
  readonly log: RunLog;
  readonly logger: RuntimeLogger;
  /** 署名した要求を送るのに要るもの */
  readonly ctx: ClientContext;
  /** 会話を送らない設定か */
  readonly muted: boolean;
  /** 一時停止の間か（`paused` か、再開の時刻の無い記録）。回ごとに読み直す */
  readonly status: { paused: boolean };
  /** 状態ディレクトリへ残す値を足す。`fields` は保存のたびに呼ぶ */
  keep(fields: () => Partial<RuntimeState>): void;
  /** 残す値を状態ディレクトリへ書く */
  persist(): Promise<void>;
};

export function createBase(dir: string, io: Io, deps: RunDeps, initial: RegisteredState): RunBase {
  const now = deps.nowMs ?? createClock().epochMs;
  const sleep = deps.sleep ?? sleepFor;
  const signer = deps.signer ?? loadSigner(initial.key_storage, dir, deps);
  const ctx: ClientContext = {
    dir,
    version: deps.version,
    signer,
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    nowMs: now,
    sleep,
  };
  const signal = deps.signal;
  const waker = createWaker(sleep);
  signal?.addEventListener("abort", () => waker.wake(), { once: true });

  const logger = deps.logger ?? openLog(dir, now);
  const logAt = new Map<string, number>();
  /** 同じ種類（送信の失敗は、送信の種類ごと）は 1 分に 1 回まで。理由の種類とラッパーの ID だけを `logs/` に書く（会話のパス・中身・token は書かない） */
  const log = (kind: string, fields: Record<string, unknown> = {}): void => {
    const at = now();
    const key = `${kind}:${String(fields["kind"] ?? "")}:${String(fields["session_id"] ?? "")}:${String(fields["reason"] ?? "")}`;
    if (at - (logAt.get(key) ?? Number.NEGATIVE_INFINITY) < LOG_REPEAT_MS) return;
    logAt.set(key, at);
    logger.warn(kind, fields);
  };
  const kept: (() => Partial<RuntimeState>)[] = [];
  return {
    dir,
    io,
    deps,
    initial,
    machineId: initial.machine_id ?? "",
    now,
    sleep,
    signal,
    waker,
    log,
    logger,
    ctx,
    muted: initial.send_declined === true,
    status: { paused: false },
    keep: (fields) => void kept.push(fields),
    persist: async () => {
      await updateState(dir, (state) => ({ ...state, ...Object.assign({}, ...kept.map((fields) => fields())) as Partial<RuntimeState> }));
    },
  };
}

export async function exists(path: string): Promise<boolean> {
  return await orMissing(access(path).then(() => true), false);
}
