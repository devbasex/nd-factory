import type { ProjectDocumentPlace } from "@nd-factory/contracts/machine-endpoint";
import { type DevContainer, type DevContainerRequest, devContainersCodec, devContainersKey, type DevContainersRow, machineKey, type MachineRow } from "@nd-factory/contracts/rows/local";
import { cond, putIfAbsent, rowToCreate, type TransactItem } from "@nd-factory/core/conditional-write";
import type { Db } from "@nd-factory/core/db";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { readOwnerMachines, teamEnabled } from "../machines/rows.ts";
import { createProjectsOfTeams, load, loadProject, repositoriesOf } from "../projects/rows.ts";
import { createSeatsOf } from "../teams/seats-of.ts";
import { documentPlaceOf } from "./containers.ts";
import type { LocalDeps } from "./index.ts";
import { ownMachine, WAKE_WINDOW_MS } from "./inputs.ts";
import { ANY } from "./rows.ts";
import { localReadAllowed } from "./visibility.ts";
import { wakeMachines } from "./wake.ts";

// 開発コンテナの一覧（#792。machines.md の「開発コンテナの一覧」）。どれが持ち主のものかは nd ランタイムが決め、ここは届いた一覧を残して持ち主に返し、持ち主が選んだ会話の表示を nd ランタイムへ渡す

// マシンの行を丸ごと上書きする書き込み。自分では書かない
export function buildDevContainersWrite(machineId: Id<"mch">, items: readonly DevContainer[], nowMs: number): TransactItem {
  const item = rowToCreate(devContainersCodec, { version: 1, machine_id: machineId, items: [...items], reported_at: new Date(nowMs).toISOString() });
  return { ...putIfAbsent({ table: "local", item, onConflict: "fail" }), condition: ANY };
}

const readList = async (db: Db, machine: Pick<MachineRow, "machine_id">): Promise<DevContainersRow | undefined> => (await load<DevContainersRow>(db, devContainersCodec, devContainersKey(machine), "local"))?.row;

// 会話を表示している開発コンテナへ渡す、共有文書の置き場（shared-documents.md の「置き場をコンテナへ伝える」）。持ち主が席を持ち、このマシンで使用するチームのプロジェクトの分だけを返す。
// nd ランタイムが会話を集めている開発コンテナ（container_id を持つもの）が無ければ、プロジェクトを読まずに null
export async function devContainerDocumentPlaces(db: Db, machine: Pick<MachineRow, "machine_id" | "user_id" | "enabled_team_ids">, webOrigin: string): Promise<ProjectDocumentPlace[] | null> {
  const list = await readList(db, machine);
  if (list?.items.some((c) => c.state === "shown" && c.container_id !== undefined) !== true) return null;
  const teams = (await createSeatsOf(db)(machine.user_id as Id<"usr">)).flatMap(({ teamId }) => (teamEnabled(machine, teamId) ? [teamId] : []));
  const places = await Promise.all(
    (await createProjectsOfTeams(db)(teams)).map(async ({ projectId, teamId }) => {
      const [project, repositories] = await Promise.all([loadProject(db, projectId), repositoriesOf(db, projectId)]);
      // 読む間にほかのチームへ移っていれば渡さない
      return project?.row.current_team_id === teamId ? [{ ...documentPlaceOf(webOrigin, teamId, project.row), repositories: repositories.map((r) => r.row.github_repo) }] : [];
    }),
  );
  // 索引の並びが変わっただけで、nd ランタイムが置き直さないようにする
  return places.flat().sort((a, b) => (a.project_id < b.project_id ? -1 : 1));
}

// まだ一覧に現れていない、持ち主の選び。nd ランタイムが済ませるか、できない理由を知らせると null になる
function pendingOf(container: DevContainer, request: DevContainerRequest | undefined): "show" | "hide" | null {
  if (request?.show === true && container.state === "not_installed") return "show";
  return request?.show === false && (container.container_id !== undefined || container.state === "install_failed") ? "hide" : null;
}

// 自分の 1 台のマシンの開発コンテナ。ほかの人のマシンと、まだ届いていないマシンは空。
// 選んだばかりでまだ済んでいないものがあれば、そのマシンを起こす（選ぶ操作の中では確定の前にしか起こせないので、直後に読むここで起こす）
export function devContainersListHandler(deps: LocalDeps): Handler {
  return async (raw, ctx) => {
    const { machine_id: wanted } = raw as { readonly machine_id: string };
    const { principal } = ctx;
    const empty: HandlerOutput = { result: { ok: true, items: [], next_cursor: null }, writes: [] };
    if ((principal.kind !== "human" && principal.kind !== "delegation") || !localReadAllowed(principal, principal.userId)) return empty;
    const machine = (await readOwnerMachines(ctx.db, principal.userId)).find((m) => m.state !== "deleted" && m.machine_id === wanted);
    if (machine === undefined) return empty;
    const row = await readList(ctx.db, machine);
    if (row === undefined) return empty;
    const requests = new Map((machine.dev_container_requests ?? []).map((r) => [r.docker_container_id, r]));
    const items = row.items.map((container) => ({ ...container, requested: pendingOf(container, requests.get(container.docker_container_id)) }));
    const fresh = items.some((c) => c.requested !== null && ctx.clock.epochMs() - Date.parse(requests.get(c.docker_container_id)?.requested_at ?? "") < WAKE_WINDOW_MS);
    if (principal.kind === "human" && fresh) await wakeMachines(deps, ctx.db, principal.userId, { type: "wake", machineId: machine.machine_id });
    return { result: { ok: true, items: [{ machine_id: row.machine_id, items, reported_at: row.reported_at }], next_cursor: null }, writes: [] };
  };
}

type UpdateItem = { readonly machine_id: string; readonly docker_container_id: string; readonly show: boolean };

// 開発コンテナの会話の表示を始める・やめる（#793）。マシンの持ち主本人のログインだけ（委任は操作の印 human_only で認可が断つ）。
// 指せるのは、そのマシンが最後に知らせた一覧にあるコンテナだけ。選んだことを行に残し、nd ランタイムが次のハートビートの応答で受ける
export const devContainersUpdateHandler: Handler = async (raw, ctx) => {
  const item = raw as UpdateItem;
  const machine = await ownMachine(ctx, item.machine_id);
  const list = machine === null ? undefined : await readList(ctx.db, machine);
  if (machine === null || list?.items.some((c) => c.docker_container_id === item.docker_container_id) !== true) return { result: { ok: false, status: 404, reason: "not_found" }, writes: [] };
  const others = (machine.dev_container_requests ?? []).filter((r) => r.docker_container_id !== item.docker_container_id && list.items.some((c) => c.docker_container_id === r.docker_container_id));
  const request: DevContainerRequest = { docker_container_id: item.docker_container_id, show: item.show, requested_at: ctx.clock.iso() };
  return {
    result: { ok: true, item: { machine_id: machine.machine_id, docker_container_id: item.docker_container_id, show: item.show } },
    writes: [
      {
        table: "local",
        op: "update",
        key: machineKey(machine),
        update: [
          { kind: "set", path: "dev_container_requests", value: [...others, request] },
          { kind: "increment", path: "version", by: 1 },
        ],
        // ハートビートと並んだら組み直す
        condition: cond.and(cond.eq("version", machine.version), cond.ne("state", "deleted")),
        onConflict: "rebuild",
      },
    ],
  };
};
