import { type ReleaseManifestOffer, type RuntimeUpdateResponse, type RuntimeUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import { releaseManifestKey } from "@nd-factory/contracts/release-files";
import { type MachineRow, type RuntimeUpdate } from "@nd-factory/contracts/rows/local";
import { isSelf } from "@nd-factory/core/auth";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { runtimeReleaseFiles } from "../web-files/released.ts";
import { ownerMachine } from "../local/inputs.ts";
import { wakeMachines } from "../local/wake.ts";
import { type RuntimeFacts, supportsFeature } from "./features.ts";
import type { MachineDeps } from "./index.ts";
import { machineWrite } from "./machine-form.ts";
import { compareVersions, isOlder, isReleaseNumber } from "./version.ts";

// nd ランタイムの更新（#700。runtime-update.md の「フロントからの更新」）。持ち主が求めた更新と、自動の更新と、nd ランタイムが知らせる段階を、マシンの行の
// runtime_update に重ねる。どの版を入れるかは、反映のステージが署名した配布のマニフェスト（RuntimeRelease か Release Manifest）だけが決め、
// その中身は nd ランタイムが配布キーで確かめる（API は確かめない）

// 年月日の番号で配っている版。番号が dev の番号に替わった後は、踏み台の版を指し続ける。manifest と url は api-fn では持たない（署名は machine-fn だけが渡す）
export type ReleasedRuntime = { readonly version: string; readonly manifest: string | null; readonly url: string | null };

// 環境変数 ND_RUNTIME_RELEASE の値（<版>,<マニフェスト>。api-fn は版だけ）を読む。空か、版の形でなければ null。
// 踏み台の版は今の配布物（downloadUrl）と違うファイルなので、取得の元はマニフェストの SHA-256 から決める
export function releaseOf(value: string | null, downloadUrl: string | null): ReleasedRuntime | null {
  const [version = "", manifest = ""] = (value ?? "").split(",");
  if (compareVersions(version, version) === null) return null;
  return manifest === "" || downloadUrl === null ? { version, manifest: null, url: null } : { version, manifest, url: new URL(`/${runtimeReleaseFiles(manifest)[0]}`, downloadUrl).href };
}

// チャンネルが指す Release Manifest。url は署名したものの置き場、version はその nd ランタイムの版、switched は本人がチャンネルを替えたか
export type PointedRelease = ReleaseManifestOffer;

// 環境変数 RELEASE_CHANNEL_DEV の値（<通し番号>,<nd ランタイムの版>）を読む。置き場は配布物と同じ配信の下にある。
// 版が年月日の番号の間は、まだ渡さないので null。本人がリリースチャンネルを替える操作はまだ無いので、switched は false
export function pointedReleaseOf(value: string | null, downloadUrl: string | null): PointedRelease | null {
  const [sequence, version = ""] = (value ?? "").split(",");
  if (downloadUrl === null || !(Number(sequence) > 0) || !isReleaseNumber(version)) return null;
  return { version, url: new URL(`/${releaseManifestKey(Number(sequence))}`, downloadUrl).href, switched: false };
}

export type Releases = Pick<MachineDeps, "release" | "pointedRelease">;
type Runtime = Pick<MachineRow, "runtime_version" | "runtime_features">;

// そのマシンに Release Manifest を渡すなら、渡すもの。渡さなければ null で、年月日の版（release）を渡す
export const releaseManifestFor = (machine: Runtime, { pointedRelease }: Releases): PointedRelease | null => (supportsFeature(machine, "release_manifest") ? pointedRelease : null);

// そのマシンに入れる版。更新が無ければ null。反映が失敗すると指し先は古い版へ戻るので、今の版より新しいときだけ更新がある（#4225）。
// 本人がチャンネルを替えたときだけは、番号が小さくても、違う版なら入れ替える
function newVersionFor(machine: Runtime, releases: Releases): string | null {
  const current = machine.runtime_version;
  if (current === undefined) return null;
  const pointed = releaseManifestFor(machine, releases);
  if (pointed?.switched === true) return pointed.version === current ? null : pointed.version;
  const offered = pointed ?? releases.release;
  return offered !== null && isOlder(current, offered.version) ? offered.version : null;
}

// 求めたか始めた更新が、この長さのあいだ進まなければ、応答が無いとフロントに出す。取得できなかった自動の更新をやり直すまでの長さにも使う
const STALLED_MS = 10 * 60_000;
// 求めてからこの長さのあいだは、フロントの読み出しのたびにマシンを起こす（受け取りそこねを防ぐ。containers.ts と同じ形）
const WAKE_WINDOW_MS = 60_000;

const underway = (update: RuntimeUpdate): boolean => update.phase !== "succeeded" && update.phase !== "failed";
const quiet = (update: RuntimeUpdate, nowMs: number): boolean => nowMs - Date.parse(update.at) > STALLED_MS;

type UpdateView = {
  available_version: string | null;
  supported: boolean;
  auto: boolean;
  state: { phase: RuntimeUpdate["phase"]; version: string; problem: NonNullable<RuntimeUpdate["problem"]> | "no_response" | null; started_at: string; at: string } | null;
};

// 入れる版が無くなって、もうすることの無い記録か。始まる前に指し先が戻った求めと、今の版より新しくない版の失敗（#4225）
const isMoot = (update: RuntimeUpdate, current: string | undefined): boolean => update.phase === "requested" || (update.phase === "failed" && current !== undefined && !isOlder(current, update.version));
// PC が版の条件で断った版か。求め直しても、同じ理由で断る
const isRefused = (update: RuntimeUpdate | undefined, version: string | null): boolean => update?.phase === "failed" && update.problem === "version_refused" && update.version === version;

// machines.list の runtime_update
export function runtimeUpdateView(row: MachineRow, releases: Releases, nowMs: number): UpdateView {
  const version = newVersionFor(row, releases);
  const last = row.runtime_update;
  const update = last !== undefined && version === null && isMoot(last, row.runtime_version) ? undefined : last;
  const stalled = update !== undefined && underway(update) && quiet(update, nowMs);
  return {
    available_version: isRefused(update, version) ? null : version,
    supported: supportsFeature(row, "runtime_update"),
    auto: row.runtime_auto_update ?? true,
    state:
      update === undefined
        ? null
        : { phase: stalled ? "failed" : update.phase, version: update.version, problem: stalled ? "no_response" : (update.problem ?? null), started_at: update.started_at, at: update.at },
  };
}

// 今、入れるか。持ち主が求めたものはいつでも、自動は、オフでなく、同じ版で失敗していないとき（取得できなかったときだけ、時間を置いてやり直す）
export function runtimeUpdateWanted(row: MachineRow, runtime: RuntimeFacts, releases: Releases, nowMs: number): RuntimeUpdateResponse["wanted"] {
  const version = newVersionFor(runtime, releases);
  if (version === null || !supportsFeature(runtime, "runtime_update")) return null;
  if (releaseManifestFor(runtime, releases) === null && releases.release?.manifest === null) return null;
  const last = row.runtime_update;
  if (last?.phase === "requested") return "requested";
  if (row.runtime_auto_update === false) return null;
  if (last?.phase === "failed" && last.version === version) return last.problem === "fetch_failed" && quiet(last, nowMs) ? "auto" : null;
  return "auto";
}

// nd ランタイムが知らせた段階を、前の更新に重ねる。進めている更新の続きなら、始めた時刻を保つ
export function reportedUpdate(last: RuntimeUpdate | undefined, report: NonNullable<RuntimeUpdateRequest["report"]>, nowIso: string): RuntimeUpdate {
  return { phase: report.phase, version: report.version, ...(report.problem === undefined ? {} : { problem: report.problem }), started_at: last !== undefined && underway(last) ? last.started_at : nowIso, at: nowIso };
}

// 入れるはずだった版以上で届いたら、更新は済んだ（手順で入れ直したときも）。変わらなければ null。row は届く前の行。
// 失敗した更新は、前に届いた版がその版より古かったときだけ済んだとする。初めからその版以上の PC が断った失敗を、済んだことにしない（#4225）
export function finishedUpdate({ runtime_update: last, runtime_version: before }: MachineRow, runtimeVersion: string, nowIso: string): RuntimeUpdate | null {
  if (last === undefined || last.phase === "succeeded" || isOlder(runtimeVersion, last.version)) return null;
  if (last.phase === "failed" && before !== undefined && !isOlder(before, last.version)) return null;
  return { phase: "succeeded", version: last.version, started_at: last.started_at, at: nowIso };
}

// 求めたばかりの更新がある自分のマシンを起こす（machines.list が読むたびに呼ぶ）
export async function wakeRequested(deps: MachineDeps, ctx: Parameters<Handler>[1], rows: readonly MachineRow[]): Promise<void> {
  if (!isSelf(ctx.principal)) return;
  for (const row of rows) {
    const update = row.runtime_update;
    if (update?.phase !== "requested" || ctx.clock.epochMs() - Date.parse(update.at) >= WAKE_WINDOW_MS) continue;
    await wakeMachines(deps, ctx.db, row.user_id as Id<"usr">, { type: "update", machineId: row.machine_id });
  }
}

const refuse = (status: 404 | 409, reason: string): HandlerOutput => ({ result: { ok: false, status, reason }, writes: [] });
const NOT_FOUND = refuse(404, "not_found");

// 更新を求める。既に進めているときは、求め直さずに受ける
export function machineRuntimeUpdateHandler(deps: Releases): Handler {
  return async (raw, ctx) => {
    const machine = await ownerMachine(ctx, (raw as { readonly machine_id?: unknown }).machine_id);
    if (machine === null) return NOT_FOUND;
    const nowMs = ctx.clock.epochMs();
    const { available_version: version, supported, state } = runtimeUpdateView(machine, deps, nowMs);
    if (version === null) return refuse(409, "runtime_update_unavailable");
    // 新しい版はあるが、この版はフロントからの更新を受けられない。PC での更新の手順は、フロントが出す
    if (!supported) return refuse(409, "runtime_outdated");
    const result = { ok: true, item: { machine_id: machine.machine_id, version } } as const;
    if (state !== null && state.phase !== "failed" && state.phase !== "succeeded") return { result, writes: [] };
    const now = ctx.clock.iso();
    const requested: RuntimeUpdate = { phase: "requested", version, started_at: now, at: now };
    return { result, writes: machineWrite(machine, [{ kind: "set", path: "runtime_update", value: requested }]) };
  };
}

export const machineAutoUpdateHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly enabled: boolean };
  const machine = await ownerMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, enabled: item.enabled } },
    writes: machineWrite(machine, [{ kind: "set", path: "runtime_auto_update", value: item.enabled }]),
  };
};
