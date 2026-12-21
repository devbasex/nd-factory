import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type RuntimeRelease, type RuntimeUpdateRequest, runtimeUpdateResponse } from "@nd-factory/contracts/machine-endpoint";
import type { RuntimeUpdateProblem } from "@nd-factory/contracts/rows/local";
import { verifyRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { z } from "zod";
import { type ClientContext, sendSigned, type SendResult } from "./client.ts";
import { restartCommand, RUNTIME_FILE } from "./install.ts";
import type { Io } from "./io.ts";
import { REQUEST_SPACING_MS } from "./schedule.ts";
import { isErrno, readState, writeFileAtomic } from "./state.ts";

// nd ランタイムが自分を新しい版へ入れ替える（#700。docs/nd-factory/detail/runtime-update.md の「フロントからの更新」）。
// サーバーの応答は信じず、固定した配布キー（state.json の response_trust）が署名したマニフェストの版と SHA-256 だけを信じる。
// 入れ替えたら終了コード 5 で終わり、常駐サービスに起こし直させる。コンテナと ndf run は別のプロセスなので止まらない。
// 新しい版が起きられなければ、切り離して残した前の版の見張り（watchUpdate）が、前の版へ戻して起こし直す

/** 入れ替えて起き直すための終了コード。常駐サービスは 3・4・0 以外で終わると起こし直す */
export const EXIT_RESTART = 5;
/** 見張りを起こすコマンドの名前 */
export const WATCH_COMMAND = "update-watch";

const NEXT_FILE = "nd-runtime.next.mjs";
const PREVIOUS_FILE = "nd-runtime.previous.mjs";
export const UPDATE_FILE = "update.json";

const DOWNLOAD_TIMEOUT_MS = 60_000;
const DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;
/** 見張りが前の版へ戻すまでの長さ。常駐サービスの起こし直しの待ち（10 秒）と、最初のハートビートまでを十分に含む */
const WATCH_STEP_MS = 5_000;
const WATCH_STEPS = 60;
/** 最小の版より古いとき、更新を聞く間隔。配っている版がまだ無ければ長くする */
const OUTDATED_POLL_MS = 30_000;
const NO_RELEASE_POLL_MS = 600_000;
/** 自動の更新を、進めている作業の終わりまで待つ上限 */
const BUSY_WAIT_MS = 30 * 60_000;

/** 入れ替えの印。restarting は新しい版が起きるのを待つ、rolled_back は前の版へ戻した */
const updateMarker = z.object({ state: z.enum(["restarting", "rolled_back"]), from: z.string(), to: z.string() });
type UpdateMarker = z.infer<typeof updateMarker>;

async function readMarker(dir: string): Promise<UpdateMarker | null> {
  try {
    return updateMarker.safeParse(JSON.parse(await readFile(join(dir, UPDATE_FILE), "utf8"))).data ?? null;
  } catch {
    return null;
  }
}
const writeMarker = (dir: string, marker: UpdateMarker): Promise<void> => writeFileAtomic(join(dir, UPDATE_FILE), `${JSON.stringify(marker)}\n`, 0o600);
const removeMarker = (dir: string): Promise<void> => rm(join(dir, UPDATE_FILE), { force: true });

/** `1.2.3` の形の版の比べ。`a` が新しければ正、等しければ 0、古ければ負 */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

class UpdateFailure extends Error {
  readonly problem: RuntimeUpdateProblem;
  constructor(problem: RuntimeUpdateProblem) {
    super(problem);
    this.problem = problem;
  }
}

async function download(url: string, doFetch: typeof fetch): Promise<Uint8Array> {
  const response = await doFetch(url, { redirect: "error", signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!response.ok || response.body === null) throw new Error(`状態 ${response.status}`);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > DOWNLOAD_MAX_BYTES) throw new Error("配布物が大きすぎる");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export type RuntimeUpdaterDeps = {
  dir: string;
  io: Io;
  ctx: ClientContext;
  /** 今、止めたくない作業を進めている（自動の更新だけが待つ） */
  busy: () => boolean;
  now: () => number;
  /** 待ち。止める合図で切り上げる */
  sleep: (ms: number) => Promise<void>;
  signal?: AbortSignal | undefined;
  /** 見張りを切り離して起こす（テストは差し替える） */
  watch?: ((nodePath: string, script: string) => void) | undefined;
  log: (kind: string, fields?: Record<string, unknown>) => void;
};

/** 見張りは、このプロセスと常駐サービスの終了に巻き込まれないよう、別のプロセスグループで起こす */
function spawnWatch(nodePath: string, script: string): void {
  spawn(nodePath, [script, WATCH_COMMAND], { detached: true, stdio: "ignore" }).unref();
}

type Failed = Exclude<SendResult, { kind: "ok" }>;
/** restart は入れ替えを終え、起き直せばよい。released は、配っている版があるか */
type UpdateStep = { kind: "failed"; failure: Failed } | { kind: "restart" } | { kind: "idle"; released: boolean };

export type RuntimeUpdater = {
  /** 起動のとき。前の版へ戻されていたら真（その報告を送る要がある） */
  begin(): Promise<boolean>;
  /** 最初の要求の結果を受けた。受け取られていれば、入れ替えの印を消して見張りを終わらせる */
  responded(result: SendResult): Promise<void>;
  /** 入れる版を聞き、今入れるなら入れ替える */
  step(): Promise<UpdateStep>;
  /** 最小の版より古い間、更新だけを待つ。`fallback` は、サーバーが更新を受け渡さないときの終了コード */
  awaitUpdate(fallback: number): Promise<number>;
};

export function createRuntimeUpdater(deps: RuntimeUpdaterDeps): RuntimeUpdater {
  const { dir, io, ctx } = deps;
  let settled = false;
  let rolledBack: string | null = null;
  let busySinceMs: number | null = null;
  const stopped = (): boolean => deps.signal?.aborted === true;

  const exchange = async (body: RuntimeUpdateRequest): Promise<SendResult> => {
    const result = await sendSigned("runtime_updates/create", body, ctx);
    await responded(result);
    return result;
  };
  // 段階の知らせは、届かなくても入れ替えを止めない。要求の間隔を空けてから送る
  const report = async (fields: NonNullable<RuntimeUpdateRequest["report"]>): Promise<void> => {
    await deps.sleep(REQUEST_SPACING_MS);
    await exchange({ report: fields });
  };

  const responded = async (result: SendResult): Promise<void> => {
    // 応答を受けていないか、新しい版の側が壊れている疑いがある結果では、起きたとみなさない
    if (settled || result.kind === "rejected" || (result.kind === "retry" && (result.reason === "network" || result.reason === "response_unverified"))) return;
    settled = true;
    if ((await readMarker(dir))?.state !== "restarting") return;
    await removeMarker(dir);
    deps.log("runtime_updated", { version: ctx.version });
  };

  const install = async (release: RuntimeRelease): Promise<void> => {
    const trusted = (await readState(dir))?.response_trust?.key;
    const manifest = trusted === undefined ? null : await verifyRuntimeManifest(release.manifest, trusted);
    // 古い版の正しいマニフェストを送り返されても、版は下げない
    if (manifest === null || manifest.version !== release.version || compareVersions(manifest.version, ctx.version) <= 0) throw new UpdateFailure("signature_invalid");
    const { version } = manifest;
    const current = join(dir, RUNTIME_FILE);
    if (io.scriptPath !== current) throw new UpdateFailure("not_installed");

    await report({ phase: "fetching", version });
    // 配布物は大きく、署名したマニフェストの SHA-256 で確かめるので、横断の部品の callHttp（JSON の要求）を通さない
    // eslint-disable-next-line no-restricted-globals -- 上の理由
    const content = await download(release.url, ctx.fetch ?? fetch).catch(() => {
      throw new UpdateFailure("fetch_failed");
    });
    await report({ phase: "verifying", version });
    if (createHash("sha256").update(content).digest("hex") !== manifest.sha256) throw new UpdateFailure("digest_mismatch");
    const next = join(dir, NEXT_FILE);
    await writeFileAtomic(next, content, 0o600);
    // 常駐サービスが使う node で動くかを、入れ替える前に確かめる
    const started = await io.exec(io.nodePath, [next, "--version"]).catch((error: unknown) => {
      throw new UpdateFailure(isErrno(error, "ENOENT") ? "node_missing" : "start_failed");
    });
    if (started.code !== 0 || !started.output.split("\n").some((line) => line.trim() === version)) throw new UpdateFailure("start_failed");

    await report({ phase: "replacing", version });
    const previous = join(dir, PREVIOUS_FILE);
    await writeFileAtomic(previous, await readFile(current), 0o600);
    await writeMarker(dir, { state: "restarting", from: ctx.version, to: version });
    await writeFileAtomic(current, content, 0o600);
    (deps.watch ?? spawnWatch)(io.nodePath, previous);
    await report({ phase: "restarting", version });
  };

  const apply = async (release: RuntimeRelease): Promise<boolean> => {
    deps.log("runtime_update_started", { version: release.version });
    try {
      await install(release);
      return true;
    } catch (error) {
      const problem = error instanceof UpdateFailure ? error.problem : "replace_failed";
      deps.log("runtime_update_failed", { version: release.version, reason: problem });
      await report({ phase: "failed", version: release.version, problem });
      return false;
    } finally {
      await rm(join(dir, NEXT_FILE), { force: true });
    }
  };

  const step = async (): Promise<UpdateStep> => {
    const result = await exchange(rolledBack === null ? {} : { report: { phase: "failed", version: rolledBack, problem: "rolled_back" } });
    if (result.kind !== "ok") return { kind: "failed", failure: result };
    if (rolledBack !== null) {
      rolledBack = null;
      await removeMarker(dir);
    }
    const response = runtimeUpdateResponse.safeParse(result.body).data;
    if (response === undefined) return { kind: "failed", failure: { kind: "retry", reason: "response_invalid" } };
    const { release, wanted } = response;
    if (release === null || wanted === null) return { kind: "idle", released: release !== null };
    if (wanted === "auto" && deps.busy()) {
      busySinceMs ??= deps.now();
      if (deps.now() - busySinceMs < BUSY_WAIT_MS) return { kind: "idle", released: true };
    }
    busySinceMs = null;
    return (await apply(release)) ? { kind: "restart" } : { kind: "idle", released: true };
  };

  return {
    begin: async () => {
      const marker = await readMarker(dir);
      if (marker === null) return false;
      if (marker.state === "rolled_back" && marker.from === ctx.version) {
        rolledBack = marker.to;
        return true;
      }
      // 手順で別の版を入れ直した。見張りに戻させない
      if (marker.state === "rolled_back" || marker.to !== ctx.version) await removeMarker(dir);
      return false;
    },
    responded,
    step,
    awaitUpdate: async (fallback) => {
      for (;;) {
        const done = await step();
        if (stopped()) return 0;
        if (done.kind === "restart") return EXIT_RESTART;
        let waitMs = OUTDATED_POLL_MS;
        if (done.kind === "idle") waitMs = done.released ? OUTDATED_POLL_MS : NO_RELEASE_POLL_MS;
        else if (done.failure.kind === "stopped") return done.failure.exitCode;
        // この経路を知らない前の API
        else if (done.failure.kind === "outdated" || done.failure.kind === "rejected") return fallback;
        else if (done.failure.kind === "limited") waitMs = Math.max(done.failure.retryAfterSeconds * 1000, OUTDATED_POLL_MS);
        await deps.sleep(waitMs);
        if (stopped()) return 0;
      }
    },
  };
}

/** 見張り（`update-watch`）。新しい版が要求を送れて印を消すまで待ち、消えなければ前の版へ戻して常駐サービスを起こし直す */
export async function watchUpdate(dir: string, io: Io, sleep: (ms: number) => Promise<void>): Promise<number> {
  for (let i = 0; i < WATCH_STEPS; i += 1) {
    await sleep(WATCH_STEP_MS);
    if ((await readMarker(dir))?.state !== "restarting") return 0;
  }
  const marker = await readMarker(dir);
  if (marker?.state !== "restarting") return 0;
  await writeFileAtomic(join(dir, RUNTIME_FILE), await readFile(join(dir, PREVIOUS_FILE)), 0o600);
  await writeMarker(dir, { ...marker, state: "rolled_back" });
  const [command, args] = restartCommand(io.platform, io.uid);
  return (await io.exec(command, args)).code === 0 ? 0 : 1;
}
