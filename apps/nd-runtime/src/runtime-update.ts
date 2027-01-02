import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type ReleaseManifestOffer, type RuntimeRelease, type RuntimeUpdateRequest, type RuntimeUpdateResponse, runtimeUpdateResponse } from "@nd-factory/contracts/machine-endpoint";
import { type ReleaseManifest, releaseManifestSchema } from "@nd-factory/contracts/release-manifest";
import { runtimeContainerFileName, runtimeFileName } from "@nd-factory/contracts/runtime-channel";
import type { MachineOwnService, NodeSwitchProblem, RuntimeUpdateProblem } from "@nd-factory/contracts/rows/local";
import { createClock } from "@nd-factory/core/clock";
import { openReleaseManifest } from "@nd-factory/core/release-manifest";
import { type RuntimeContainerManifest, type RuntimeManifest, verifyRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { z } from "zod";
import { bundledNodePath } from "./bundled-node.ts";
import { type ClientContext, sendSigned, type SendResult } from "./client.ts";
import { spawnApart } from "./command.ts";
import { download, type DownloadLimits } from "./download.ts";
import { reloadService, restartCommand, RUNTIME_FILE } from "./install.ts";
import type { Io } from "./io.ts";
import { openLog, type RuntimeLog } from "./logs.ts";
import type { RuntimeContainer } from "./runtime-container.ts";
import { ensureLauncher, nodeMarker, type NodeEnv, nodeSwitchState, rollbackNode, RUNNING_NODE, runningOn, settleNode, switchNode } from "./node-switch.ts";
import { detectOwnService } from "./own-service.ts";
import { hasReceived, isRunning, readReceipts, receivedAfter, refusalOf, type ReleaseReceipts, type ReleaseRefusal, writeReceipts } from "./release-receipts.ts";
import { REQUEST_SPACING_MS } from "./schedule.ts";
import { isErrno, isProcessAlive, readState, writeFileAtomic } from "./state.ts";

// nd ランタイムが自分を新しい版へ入れ替える（#700。docs/nd-factory/detail/runtime-update.md の「フロントからの更新」）。
// サーバーの応答は信じず、固定した配布キー（state.json の response_trust）が署名したマニフェスト（年月日の番号の RuntimeManifest か、Release Manifest）の版と SHA-256 だけを信じる。
// 入れ替えたら run が終了コード 5 を返し、プロセスはすぐに終わって（endForRestart）、常駐サービスに起こし直させる。コンテナと ndf run は別のプロセスなので止まらない。
// 新しい版が起きられなければ、切り離して残した前の版の見張り（watchUpdate）が、前の版へ戻して起こし直す

/** 入れ替えて起き直すための、`run` の終了コード。プロセスは `endForRestart` で終わる */
export const EXIT_RESTART = 5;

/**
 * 新しい版で起き直すために、記録を書き終えた常駐をすぐに終える。
 * `process.exit` は libuv の作業スレッドの終わりを待つので、ファイルを開く所で止まったスレッドが 1 本でもあると終われない。
 * 待たずに終わるよう自分に SIGKILL を送る。launchd（SuccessfulExit が偽）と systemd（on-failure）は、シグナルで終わった常駐も起こし直す
 */
export function endForRestart(): void {
  process.kill(process.pid, "SIGKILL");
}
/** 見張りを起こすコマンドの名前 */
export const WATCH_COMMAND = "update-watch";
/** 見張りに、書き替えた常駐サービスの設定を読み直させる引数（同梱の Node.js へ移るとき） */
export const WATCH_RELOAD = "--reload";

const NEXT_FILE = "nd-runtime.next.mjs";
const PREVIOUS_FILE = "nd-runtime.previous.mjs";
export const UPDATE_FILE = "update.json";

const DOWNLOAD_LIMITS: DownloadLimits = { timeoutMs: 60_000, maxBytes: 32 * 1024 * 1024, redirect: "error" };
const MANIFEST_LIMITS: DownloadLimits = { timeoutMs: 60_000, maxBytes: 64 * 1024, redirect: "error" };
/** 見張りが前の版へ戻すまでの長さ。常駐サービスの起こし直しの待ち（10 秒）と、最初のハートビートまでを十分に含む */
const WATCH_STEP_MS = 5_000;
const WATCH_STEPS = 60;
/** 最小の版より古いとき、更新を聞く間隔。配っている版がまだ無ければ長くする */
const OUTDATED_POLL_MS = 30_000;
const NO_RELEASE_POLL_MS = 600_000;
/** 自動の更新を、進めている作業の終わりまで待つ上限 */
const BUSY_WAIT_MS = 30 * 60_000;
/** 本体の版が変わらない更新（コンテナの部分だけ）はハートビートで知らされないので、この間隔で聞く */
const PART_POLL_MS = 60 * 60_000;

/**
 * 入れ替えの印。restarting は新しい版が起きるのを待つ、rolled_back は前の版へ戻した。node は Node.js を替えたときの戻し方。
 * pid は入れ替えた古い常駐のプロセス（前の版が書いた印には無い）
 */
export const updateMarker = z.object({ state: z.enum(["restarting", "rolled_back"]), from: z.string(), to: z.string(), pid: z.int().min(1).optional(), node: nodeMarker.optional() });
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

/** この版へ入れ替えて、まだサーバーの応答を受けていないか。この間に終われば、見張りが前の版へ戻す */
export async function isStartingAfterUpdate(dir: string, version: string): Promise<boolean> {
  const marker = await readMarker(dir);
  return marker?.state === "restarting" && marker.to === version;
}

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
  /** 署名の合う Release Manifest を受けなかった理由 */
  readonly refused: ReleaseRefusal | undefined;
  constructor(problem: RuntimeUpdateProblem, refused?: ReleaseRefusal) {
    super(problem);
    this.problem = problem;
    this.refused = refused;
  }
}

/** 署名と、入れてよい条件を確かめ終えた版。receipts は、入れ替える直前に残す Release Manifest の記録 */
type Verified = { version: string; url: string; sha256: string; receipts?: ReleaseReceipts };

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
  watch?: ((nodePath: string, script: string, args: readonly string[]) => void) | undefined;
  /** 今動いている Node.js と束ねた同梱の版（テストが差し替える） */
  node?: NodeEnv | undefined;
  /** nd ランタイムのコンテナの部分の置き先。無ければ、コンテナの部分を入れない */
  container?: Pick<RuntimeContainer, "stale" | "update" | "keep"> | undefined;
  log: RuntimeLog;
};

function spawnWatch(nodePath: string, script: string, args: readonly string[]): void {
  spawnApart(nodePath, [script, WATCH_COMMAND, ...args]);
}

type Failed = Exclude<SendResult, { kind: "ok" }>;
/** restart は入れ替えを終え、起き直せばよい。released は、配っている版があるか */
type UpdateStep = { kind: "failed"; failure: Failed } | { kind: "restart" } | { kind: "idle"; released: boolean };

export type RuntimeUpdater = {
  /** 起動のとき。前の版へ戻されていたら真（その報告を送る要がある） */
  begin(): Promise<boolean>;
  /** コンテナの部分の新しい版を聞く時刻か */
  due(): boolean;
  /** 最初の要求の結果を受けた。受け取られていれば、入れ替えの印を消して見張りを終わらせる */
  responded(result: SendResult): Promise<void>;
  /** 同梱の Node.js へ移れていない理由。移れているか、まだ試していなければ null */
  nodeSwitchProblem(): NodeSwitchProblem | null;
  /** 起動の設定を利用者が自分で管理しているときの知らせ（#2202）。そうでないか、見分けられなければ null */
  ownService(): MachineOwnService | null;
  /** 入れる版を聞き、今入れるなら入れ替える */
  step(): Promise<UpdateStep>;
  /** 最小の版より古い間、更新だけを待つ。`fallback` は、サーバーが更新を受け渡さないときの終了コード */
  awaitUpdate(fallback: number): Promise<number>;
};

type Place = Pick<RuntimeUpdaterDeps, "dir" | "ctx">;
type Report = (fields: NonNullable<RuntimeUpdateRequest["report"]>) => Promise<void>;

/** 状態ディレクトリに入れた配布物で動いているか。直に打った写しは、コンテナの部分を入れない */
const isInstalled = ({ dir, io }: Pick<RuntimeUpdaterDeps, "dir" | "io">): boolean => io.scriptPath === join(dir, RUNTIME_FILE);

/** 署名を確かめたマニフェスト。合わなければ null */
async function manifestOf({ dir }: Place, release: RuntimeRelease): Promise<RuntimeManifest | null> {
  const trusted = (await readState(dir))?.response_trust?.key;
  const manifest = trusted === undefined ? null : await verifyRuntimeManifest(release.manifest, trusted);
  return manifest?.version === release.version ? manifest : null;
}

/**
 * 配っているコンテナの部分を置く。本体が配っている版で動いているときだけ行い、古ければ本体の更新を先にする
 * （本体の更新に失敗して前の版へ戻ったときは、コンテナの部分も前のままにする）
 */
async function updatePart({ dir, io, ctx, container }: RuntimeUpdaterDeps, offered: RuntimeContainerManifest | undefined, runtimeUrl: string, auto: boolean): Promise<void> {
  if (container === undefined || !isInstalled({ dir, io })) return;
  // eslint-disable-next-line no-restricted-globals -- 配布物の取得。下の download と同じ理由
  await container.update(offered, auto, async (sha256) => await download(new URL(runtimeContainerFileName(sha256), runtimeUrl).href, ctx.fetch ?? fetch, DOWNLOAD_LIMITS));
  // 次のハートビートを待たずに開く。前の版の部分は、この本体が足した頼み（文の取り消しなど）を断る
  void container.keep();
}

/** 年月日の番号の配布のマニフェストが指す版 */
async function verifyRelease(place: Place, release: RuntimeRelease): Promise<Verified> {
  const manifest = await manifestOf(place, release);
  if (manifest === null) throw new UpdateFailure("signature_invalid");
  // 古い版の正しいマニフェストを送り返されても、版は下げない。Release Manifest を受けた後は、番号の形が違って比べられないので受けない
  if (compareVersions(manifest.version, place.ctx.version) <= 0 || hasReceived(await readReceipts(place.dir))) throw new UpdateFailure("version_refused");
  return { version: manifest.version, url: release.url, sha256: manifest.sha256 };
}

/** 配布キーの署名と形を確かめた Release Manifest */
async function openOffer({ dir, ctx }: Place, offer: ReleaseManifestOffer): Promise<ReleaseManifest> {
  // eslint-disable-next-line no-restricted-globals -- 署名で確かめるファイルの取得。下の download と同じ理由
  const jws = await download(offer.url, ctx.fetch ?? fetch, MANIFEST_LIMITS).catch(() => {
    throw new UpdateFailure("fetch_failed");
  });
  const trusted = (await readState(dir))?.response_trust?.key;
  const manifest = releaseManifestSchema.safeParse(await openReleaseManifest(jws.toString("utf8"), trusted === undefined ? [] : [trusted])).data;
  if (manifest?.components.runtime.version !== offer.version) throw new UpdateFailure("signature_invalid");
  return manifest;
}

const runtimeUrlOf = (offer: ReleaseManifestOffer, manifest: ReleaseManifest): string => new URL(`/downloads/${runtimeFileName(manifest.components.runtime.sha256)}`, offer.url).href;

/** 受けてよい Release Manifest なら、受けた後の記録。よくなければ投げる */
function acceptOffer(receipts: ReleaseReceipts, version: string, manifest: ReleaseManifest, offer: ReleaseManifestOffer): ReleaseReceipts {
  const refused = refusalOf(receipts, version, manifest, offer.switched);
  if (refused !== null) throw new UpdateFailure("version_refused", refused);
  return receivedAfter(receipts, version, manifest);
}

async function verifyOffer(place: Place, offer: ReleaseManifestOffer): Promise<Verified> {
  const manifest = await openOffer(place, offer);
  const receipts = acceptOffer(await readReceipts(place.dir), place.ctx.version, manifest, offer);
  return { version: offer.version, url: runtimeUrlOf(offer, manifest), sha256: manifest.components.runtime.sha256, receipts };
}

/** 本体の中身が変わらない Release Manifest を受ける。入れ替えずに、記録とコンテナの部分だけを進める */
async function followOffer(deps: RuntimeUpdaterDeps, offer: ReleaseManifestOffer, auto: boolean): Promise<void> {
  const { dir, ctx } = deps;
  try {
    const manifest = await openOffer(deps, offer);
    const receipts = await readReceipts(dir);
    if (!isRunning(receipts, ctx.version, manifest)) await writeReceipts(dir, acceptOffer(receipts, ctx.version, manifest, offer));
    await updatePart(deps, manifest.components.runtime_container, runtimeUrlOf(offer, manifest), auto);
  } catch (error) {
    logFailure(deps.log, offer.version, error);
  }
}

function logFailure(log: RuntimeLog, version: string, error: unknown): RuntimeUpdateProblem {
  const { problem, refused } = error instanceof UpdateFailure ? error : { problem: "replace_failed" as const, refused: undefined };
  log("runtime_update_failed", { version, reason: problem, ...(refused === undefined ? {} : { refused }) });
  return problem;
}

/** 確かめた版を取得し、動くかを見てから入れ替えて、見張りを起こす */
async function install({ dir, io, ctx, watch }: RuntimeUpdaterDeps, { version, url, sha256, receipts }: Verified, report: Report): Promise<void> {
  const current = join(dir, RUNTIME_FILE);
  if (io.scriptPath !== current) throw new UpdateFailure("not_installed");

  await report({ phase: "fetching", version });
  // 配布物は大きく、署名したマニフェストの SHA-256 で確かめるので、横断の部品の callHttp（JSON の要求）を通さない
  // eslint-disable-next-line no-restricted-globals -- 上の理由
  const content = await download(url, ctx.fetch ?? fetch, DOWNLOAD_LIMITS).catch(() => {
    throw new UpdateFailure("fetch_failed");
  });
  await report({ phase: "verifying", version });
  if (createHash("sha256").update(content).digest("hex") !== sha256) throw new UpdateFailure("digest_mismatch");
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
  // 入れ替える前に残す。後にすると、間で落ちたときに、入れた版の通し番号を忘れる
  if (receipts !== undefined) await writeReceipts(dir, receipts);
  await writeMarker(dir, { state: "restarting", from: ctx.version, to: version, pid: process.pid });
  await writeFileAtomic(current, content, 0o600);
  (watch ?? spawnWatch)(io.nodePath, previous, []);
  await report({ phase: "restarting", version });
}

/** 確かめて入れ替える。できなければ理由を知らせて偽 */
async function apply(deps: RuntimeUpdaterDeps, version: string, verify: () => Promise<Verified>, report: Report): Promise<boolean> {
  deps.log("runtime_update_started", { version });
  try {
    await install(deps, await verify(), report);
    return true;
  } catch (error) {
    await report({ phase: "failed", version, problem: logFailure(deps.log, version, error) });
    return false;
  } finally {
    await rm(join(deps.dir, NEXT_FILE), { force: true });
  }
}

/** サーバーとの受け渡し。最初の応答を受けたら、入れ替えの印を消して見張りを終わらせる */
function createExchange({ dir, io, ctx, sleep, log }: RuntimeUpdaterDeps, node: NodeEnv) {
  let settled = false;
  const responded = async (result: SendResult): Promise<void> => {
    // 応答を受けていないか、新しい版の側が壊れている疑いがある結果では、起きたとみなさない
    if (settled || result.kind === "rejected" || (result.kind === "retry" && (result.reason === "network" || result.reason === "response_unverified"))) return;
    settled = true;
    const marker = await readMarker(dir);
    if (marker?.state !== "restarting") return;
    // Node.js を替えた印は、替えた先の Node.js で起きた常駐だけが消す。前の形で起こし直された常駐が消すと、見張りが戻せなくなる
    if (marker.node !== undefined && !runningOn(marker.node, io, node)) return;
    await removeMarker(dir);
    if (marker.node !== undefined) await settleNode(dir);
    log("runtime_updated", { version: ctx.version, ...(marker.node === undefined ? {} : { node: marker.node.version }) });
  };
  const exchange = async (body: RuntimeUpdateRequest): Promise<SendResult> => {
    // 断られても、ここでは何もしない: 版の受け取りは、呼び手が結果を見て次のハートビートの知らせまで待ち、段階の知らせは、届かなくても入れ替えを進める
    const result = await sendSigned("runtime_updates/create", body, ctx, () => undefined);
    await responded(result);
    return result;
  };
  // 段階の知らせは、届かなくても入れ替えを止めない。要求の間隔を空けてから送る
  const report: Report = async (fields) => {
    await sleep(REQUEST_SPACING_MS);
    await exchange({ report: fields });
  };
  return { settled: () => settled, responded, exchange, report };
}

/** 同梱の Node.js への移り替え */
function createNodeMove(deps: RuntimeUpdaterDeps, node: NodeEnv, settled: () => boolean) {
  const { dir, io, ctx } = deps;
  let nodeProblem: NodeSwitchProblem | null = null;
  let own = false;

  /** 同梱の Node.js へ移る先。移る要が無いか、その版で移れなかったなら null で、理由を覚える */
  const nodeSwitchTarget = async () => {
    const { due, problem } = await nodeSwitchState(dir, io, node);
    if (due === null) nodeProblem = problem;
    return due;
  };

  /**
   * 同梱の Node.js へ移るか、同梱の版を替える（#1718）。替えたら真で、終了コード 5 で起き直す。
   * 前の入れ替えを確かめ終えるまでは替えない。失敗しても今の形のまま動き続ける
   */
  const moveNode = async (): Promise<boolean> => {
    if (!settled() || (await readMarker(dir))?.state === "restarting") return false;
    const due = await nodeSwitchTarget();
    if (due === null) return false;
    // eslint-disable-next-line no-restricted-globals -- 配布物の取得。上の download と同じ理由
    const switched = await switchNode(dir, io, due, ctx.fetch ?? fetch, ctx.version, own).catch((error: unknown) => ({ ok: false as const, reason: "replace_failed" as const, code: error instanceof Error && "code" in error ? String(error.code) : "error" }));
    if (!switched.ok) {
      nodeProblem = switched.reason;
      deps.log("node_switch_failed", { node: due.dist.version, reason: switched.reason, ...("code" in switched ? { code: switched.code } : {}) });
      return false;
    }
    await writeMarker(dir, { state: "restarting", from: ctx.version, to: ctx.version, pid: process.pid, node: switched.marker });
    // 見張りは今動いている Node.js の実体で起こす（`current` はもう新しい版を指す）
    (deps.watch ?? spawnWatch)(io.execPath, io.scriptPath, switched.marker.service === undefined ? [] : [WATCH_RELOAD]);
    deps.log("node_switched", { node: switched.marker.version, service: switched.marker.service !== undefined });
    return true;
  };

  return {
    /** 起動のとき。移る要があれば真 */
    begin: async (): Promise<boolean> => {
      own = (await detectOwnService(io, dir)) !== null;
      // 入口を置かない前の版で同梱の Node.js へ移り終えた PC にも置く。置けなくても、常駐は動き続ける
      await ensureLauncher(dir, io).catch((error: unknown) => {
        deps.log("node_switch_failed", { node: node.version, reason: "launcher_write_failed", code: error instanceof Error && "code" in error ? String(error.code) : "error" });
      });
      return (await nodeSwitchTarget()) !== null;
    },
    moveNode,
    problem: () => nodeProblem,
    // 自分で管理している PC の service_missing は、同梱の Node.js を置いて確かめ終え、設定を替えるのを待っている
    ownService: () => (own ? { node_path: nodeProblem === "service_missing" ? bundledNodePath(dir) : null } : null),
  };
}

/** 次に聞くまでの長さか、終わるときの終了コード */
function afterStep(done: UpdateStep, fallback: number): { waitMs: number } | { exitCode: number } {
  if (done.kind === "restart") return { exitCode: EXIT_RESTART };
  if (done.kind === "idle") return { waitMs: done.released ? OUTDATED_POLL_MS : NO_RELEASE_POLL_MS };
  const { failure } = done;
  switch (failure.kind) {
    case "stopped":
      return { exitCode: failure.exitCode };
    // この経路を知らない前の API
    case "outdated":
    case "rejected":
      return { exitCode: fallback };
    case "limited":
      return { waitMs: Math.max(failure.retryAfterSeconds * 1000, OUTDATED_POLL_MS) };
    default:
      return { waitMs: OUTDATED_POLL_MS };
  }
}

export function createRuntimeUpdater(deps: RuntimeUpdaterDeps): RuntimeUpdater {
  const { dir, ctx } = deps;
  const node = deps.node ?? RUNNING_NODE;
  const { settled, responded, exchange, report } = createExchange(deps, node);
  const nodeMove = createNodeMove(deps, node, settled);
  let rolledBack: string | null = null;
  /** 起動のとき、本体の版に合うコンテナの部分をまだ置いていなかった。聞くまで真。前の版の部分は、この本体が足した頼みを断る（#2438） */
  let partDue = false;
  let busySinceMs: number | null = null;
  let askedAtMs = deps.now();
  const stopped = (): boolean => deps.signal?.aborted === true;

  /** 入れる版を聞く。前の版へ戻されていたら、その報告を添える */
  const ask = async (): Promise<{ kind: "failed"; failure: Failed } | { kind: "ok"; response: RuntimeUpdateResponse }> => {
    askedAtMs = deps.now();
    partDue = false;
    const result = await exchange(rolledBack === null ? {} : { report: { phase: "failed", version: rolledBack, problem: "rolled_back" } });
    if (result.kind !== "ok") return { kind: "failed", failure: result };
    if (rolledBack !== null) {
      rolledBack = null;
      await removeMarker(dir);
    }
    const response = runtimeUpdateResponse.safeParse(result.body).data;
    return response === undefined ? { kind: "failed", failure: { kind: "retry", reason: "response_invalid" } } : { kind: "ok", response };
  };

  /** 配っている版で動いているとき、入れ替えずに進める分 */
  const follow = async ({ release, release_manifest: offer, wanted, auto_update }: RuntimeUpdateResponse): Promise<void> => {
    const auto = auto_update === true;
    if (offer?.version === ctx.version) await followOffer(deps, offer, auto);
    else if (offer === undefined && wanted === null && release?.version === ctx.version) await updatePart(deps, (await manifestOf(deps, release))?.container, release.url, auto);
  };

  /** 自動の更新を、進めている作業の終わりまで待つか */
  const waitsForWork = (wanted: RuntimeUpdateResponse["wanted"]): boolean => {
    if (wanted === "auto" && deps.busy()) {
      busySinceMs ??= deps.now();
      if (deps.now() - busySinceMs < BUSY_WAIT_MS) return true;
    }
    busySinceMs = null;
    return false;
  };

  const step = async (): Promise<UpdateStep> => {
    const asked = await ask();
    if (asked.kind === "failed") return asked;
    const { release, release_manifest: offer, wanted } = asked.response;
    await follow(asked.response);
    const offered = offer ?? release;
    if (offered === null || wanted === null || offer?.version === ctx.version) return (await nodeMove.moveNode()) ? { kind: "restart" } : { kind: "idle", released: offered !== null };
    if (waitsForWork(wanted)) return { kind: "idle", released: true };
    const verify = offer === undefined ? async () => await verifyRelease(deps, offered as RuntimeRelease) : async () => await verifyOffer(deps, offer);
    return (await apply(deps, offered.version, verify, report)) ? { kind: "restart" } : { kind: "idle", released: true };
  };

  return {
    begin: async () => {
      const marker = await readMarker(dir);
      const nodeDue = await nodeMove.begin();
      partDue = isInstalled(deps) && deps.container?.stale() === true;
      // 同梱の Node.js へ移る要があれば、最初の受け渡しを急ぐ（応答を受けた後に移る）
      // コンテナの部分をまだ置いていないときも同じ
      if (marker === null) return partDue || nodeDue;
      if (marker.state === "rolled_back" && marker.from === ctx.version) {
        rolledBack = marker.to;
        return true;
      }
      // 手順で別の版を入れ直した。見張りに戻させない
      if (marker.state === "rolled_back" || marker.to !== ctx.version) await removeMarker(dir);
      // 更新で起き直した回も急ぐ。間隔（PART_POLL_MS）を待つと、それより短い間隔で更新が続く間、待ち直しになって移れない（#2114）
      return nodeDue;
    },
    nodeSwitchProblem: nodeMove.problem,
    ownService: nodeMove.ownService,
    // 更新で起き直した回は、ハートビートが受け取られてから急ぐ。先に聞くと、ハートビートを断られる新しい版も起きたとみなしてしまう
    due: () => isInstalled(deps) && deps.container !== undefined && ((partDue && settled()) || deps.now() - askedAtMs >= PART_POLL_MS),
    responded,
    step,
    awaitUpdate: async (fallback) => {
      for (;;) {
        const done = await step();
        if (stopped()) return 0;
        const after = afterStep(done, fallback);
        if ("exitCode" in after) return after.exitCode;
        await deps.sleep(after.waitMs);
        if (stopped()) return 0;
      }
    },
  };
}

/** 前の版へ戻す理由。古い常駐がまだ残っていれば、新しい版は起こされてもいない */
function rollbackReason({ pid }: UpdateMarker): "old_not_exited" | "new_not_started" | "unknown" {
  if (pid === undefined) return "unknown";
  return isProcessAlive(String(pid)) ? "old_not_exited" : "new_not_started";
}

/**
 * 見張り（`update-watch`）。新しい版が要求を送れて印を消すまで待ち、消えなければ前の版へ戻して常駐サービスを起こし直す。
 * `reload` なら、先に書き替えた常駐サービスの設定を読み直させる（同梱の Node.js へ移るとき。常駐の中からは読み直せない）
 */
export async function watchUpdate(dir: string, io: Io, sleep: (ms: number) => Promise<void>, reload = false): Promise<number> {
  if (reload) {
    // 常駐が終わるのを少し待ってから読み直させる。読み直せなくても、印が消えなければ下で前の形へ戻す
    await sleep(WATCH_STEP_MS);
    await reloadService(io, sleep);
  }
  for (let i = 0; i < WATCH_STEPS; i += 1) {
    await sleep(WATCH_STEP_MS);
    if ((await readMarker(dir))?.state !== "restarting") return 0;
  }
  const marker = await readMarker(dir);
  if (marker?.state !== "restarting") return 0;
  // 戻して起こし直すと古い常駐も終わるので、理由は先に見分ける
  const reason = rollbackReason(marker);
  const logRolledBack = (): void =>
    openLog(dir, createClock().epochMs).warn("runtime_rolled_back", { from: marker.from, to: marker.to, reason, ...(marker.node === undefined ? {} : { node: marker.node.version }) });
  if (marker.node !== undefined) {
    await rollbackNode(dir, marker.node);
    await writeMarker(dir, { ...marker, state: "rolled_back" });
    logRolledBack();
    if (marker.node.service !== undefined) return (await reloadService(io, sleep)) ? 0 : 1;
    const [command, args] = restartCommand(io.platform, io.uid);
    return (await io.exec(command, args)).code === 0 ? 0 : 1;
  }
  await writeFileAtomic(join(dir, RUNTIME_FILE), await readFile(join(dir, PREVIOUS_FILE)), 0o600);
  await writeMarker(dir, { ...marker, state: "rolled_back" });
  logRolledBack();
  const [command, args] = restartCommand(io.platform, io.uid);
  return (await io.exec(command, args)).code === 0 ? 0 : 1;
}
