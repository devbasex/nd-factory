import { type RuntimeUpdateResponse, type RuntimeUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import { machineKey, type MachineRow, type RuntimeUpdate } from "@nd-factory/contracts/rows/local";
import { cond, type UpdateAction } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { ownMachine } from "../local/inputs.ts";
import { wakeMachines } from "../local/wake.ts";
import { type RuntimeFacts, supportsFeature } from "./features.ts";
import type { MachineDeps } from "./index.ts";
import { compareVersions } from "./version.ts";

// nd ランタイムの更新（#700。machines.md の「画面からの更新」）。持ち主が求めた更新と、自動の更新と、nd ランタイムが知らせる段階を、マシンの行の
// runtime_update に重ねる。どの版を入れるかは、反映のステージが署名した配布のマニフェスト（RuntimeRelease）だけが決め、
// その中身は nd ランタイムが配布キーで確かめる（API は確かめない）

// 配っている版。manifest は api-fn では持たない（署名は machine-fn だけが渡す）
export type ReleasedRuntime = { readonly version: string; readonly manifest: string | null };

// 環境変数 ND_RUNTIME_RELEASE の値（<版>,<マニフェスト>。api-fn は版だけ）を読む。空か、版の形でなければ null
export function releaseOf(value: string | null): ReleasedRuntime | null {
  const [version = "", manifest] = (value ?? "").split(",");
  return compareVersions(version, version) === null ? null : { version, manifest: manifest === undefined || manifest === "" ? null : manifest };
}

// 求めたか始めた更新が、この長さのあいだ進まなければ、応答が無いと画面に出す。取得できなかった自動の更新をやり直すまでの長さにも使う
const STALLED_MS = 10 * 60_000;
// 求めてからこの長さのあいだは、画面の読み出しのたびにマシンを起こす（受け取りそこねを防ぐ。containers.ts と同じ形）
const WAKE_WINDOW_MS = 60_000;

const older = (version: string, than: string): boolean => {
  const against = compareVersions(version, than);
  return against !== null && against < 0;
};
const underway = (update: RuntimeUpdate): boolean => update.phase !== "succeeded" && update.phase !== "failed";
const quiet = (update: RuntimeUpdate, nowMs: number): boolean => nowMs - Date.parse(update.at) > STALLED_MS;

type UpdateView = {
  available_version: string | null;
  supported: boolean;
  auto: boolean;
  state: { phase: RuntimeUpdate["phase"]; version: string; problem: NonNullable<RuntimeUpdate["problem"]> | "no_response" | null; started_at: string; at: string } | null;
};

// machines.list の runtime_update
export function runtimeUpdateView(row: MachineRow, release: string | null, nowMs: number): UpdateView {
  const current = row.runtime_version;
  const update = row.runtime_update;
  const stalled = update !== undefined && underway(update) && quiet(update, nowMs);
  return {
    available_version: release !== null && current !== undefined && older(current, release) ? release : null,
    supported: supportsFeature(row, "runtime_update"),
    auto: row.runtime_auto_update ?? true,
    state:
      update === undefined
        ? null
        : { phase: stalled ? "failed" : update.phase, version: update.version, problem: stalled ? "no_response" : (update.problem ?? null), started_at: update.started_at, at: update.at },
  };
}

// 今、入れるか。持ち主が求めたものはいつでも、自動は、オフでなく、同じ版で失敗していないとき（取得できなかったときだけ、時間を置いてやり直す）
export function runtimeUpdateWanted(row: MachineRow, runtime: RuntimeFacts, release: ReleasedRuntime | null, nowMs: number): RuntimeUpdateResponse["wanted"] {
  if (release === null || release.manifest === null || !older(runtime.runtime_version, release.version) || !supportsFeature(runtime, "runtime_update")) return null;
  const last = row.runtime_update;
  if (last?.phase === "requested") return "requested";
  if (row.runtime_auto_update === false) return null;
  if (last?.phase === "failed" && last.version === release.version) return last.problem === "fetch_failed" && quiet(last, nowMs) ? "auto" : null;
  return "auto";
}

// nd ランタイムが知らせた段階を、前の更新に重ねる。進めている更新の続きなら、始めた時刻を保つ
export function reportedUpdate(last: RuntimeUpdate | undefined, report: NonNullable<RuntimeUpdateRequest["report"]>, nowIso: string): RuntimeUpdate {
  return { phase: report.phase, version: report.version, ...(report.problem === undefined ? {} : { problem: report.problem }), started_at: last !== undefined && underway(last) ? last.started_at : nowIso, at: nowIso };
}

// 入れるはずだった版以上でハートビートが届いたら、更新は済んだ（手順で入れ直したときも）。変わらなければ null
export function finishedUpdate(last: RuntimeUpdate | undefined, runtimeVersion: string, nowIso: string): RuntimeUpdate | null {
  if (last === undefined || last.phase === "succeeded" || older(runtimeVersion, last.version)) return null;
  return { phase: "succeeded", version: last.version, started_at: last.started_at, at: nowIso };
}

// 求めたばかりの更新がある自分のマシンを起こす（machines.list が読むたびに呼ぶ）
export async function wakeRequested(deps: MachineDeps, ctx: Parameters<Handler>[1], rows: readonly MachineRow[]): Promise<void> {
  if (ctx.principal.kind !== "human") return;
  for (const row of rows) {
    const update = row.runtime_update;
    if (update?.phase !== "requested" || ctx.clock.epochMs() - Date.parse(update.at) >= WAKE_WINDOW_MS) continue;
    await wakeMachines(deps, ctx.db, row.user_id as Id<"usr">, { type: "update", machineId: row.machine_id });
  }
}

const NOT_FOUND: HandlerOutput = { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };

// マシンの行だけを書き換える。ハートビートと並んだら組み直す
function machineWrite(machine: MachineRow, actions: UpdateAction[]): HandlerOutput["writes"] {
  return [
    {
      table: "local",
      op: "update",
      key: machineKey(machine),
      update: [...actions, { kind: "increment", path: "version", by: 1 }],
      condition: cond.and(cond.eq("version", machine.version), cond.ne("state", "deleted")),
      onConflict: "rebuild",
    },
  ];
}

// 更新を求める。既に進めているときは、求め直さずに受ける
export function machineRuntimeUpdateHandler(deps: Pick<MachineDeps, "release">): Handler {
  return async (raw, ctx) => {
    const machine = await ownMachine(ctx, (raw as { readonly machine_id?: unknown }).machine_id);
    if (machine === null) return NOT_FOUND;
    const nowMs = ctx.clock.epochMs();
    const { available_version: version, supported, state } = runtimeUpdateView(machine, deps.release?.version ?? null, nowMs);
    if (version === null || !supported) return { result: { ok: false, status: 409, reason: "runtime_update_unavailable" }, writes: [] };
    const result = { ok: true, item: { machine_id: machine.machine_id, version } } as const;
    if (state !== null && state.phase !== "failed" && state.phase !== "succeeded") return { result, writes: [] };
    const now = ctx.clock.iso();
    const requested: RuntimeUpdate = { phase: "requested", version, started_at: now, at: now };
    return { result, writes: machineWrite(machine, [{ kind: "set", path: "runtime_update", value: requested }]) };
  };
}

export const machineAutoUpdateHandler: Handler = async (raw, ctx) => {
  const item = raw as { readonly machine_id: string; readonly enabled: boolean };
  const machine = await ownMachine(ctx, item.machine_id);
  if (machine === null) return NOT_FOUND;
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, enabled: item.enabled } },
    writes: machineWrite(machine, [{ kind: "set", path: "runtime_auto_update", value: item.enabled }]),
  };
};
