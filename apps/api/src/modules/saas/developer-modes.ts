import { developerModeCodec } from "@nd-factory/contracts/rows/saas";
import { putIfAbsent, rowToCreate } from "@nd-factory/core/conditional-write";
import type { HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import type { Id } from "@nd-factory/core/ids";
import { loadProject } from "../projects/rows.ts";
import { failed, failedAtLimit, pageOf } from "../teams/rules.ts";
import { deleteDeveloperMode, developerModesOf } from "./developer-mode-rows.ts";
import { countBy, readMark, withOwnerCheck, type SaasOwnerCheck } from "./owners.ts";

// 開発者モードの読み出しと切り替え（saas_developer_modes.*。docs/nd-factory/detail/saas-admin.md の「開発者モード」）。
// どちらも、呼んだ人に見えるプロジェクトと、本人の行だけを扱う

type Owner = Extract<SaasOwnerCheck, { ok: true }>;

// 1 人が入れられる数。SaaS オーナーを外すときと退会のときに、1 つのトランザクションで全部を消せる数にする
const DEVELOPER_MODES_MAX = 20;

export async function listDeveloperModes(ctx: HandlerContext, me: Owner, visible: readonly Id<"prj">[], item: { readonly limit?: number; readonly cursor?: string }): Promise<HandlerOutput> {
  const page = pageOf(visible, (id) => id, item);
  const [modes, projects] = await Promise.all([developerModesOf(ctx.db, me.person), Promise.all(page.items.map((id) => loadProject(ctx.db, id)))]);
  const on = new Set(modes.map(({ row }) => row.project_id));
  const items = projects.flatMap((p) => (p === null ? [] : [{ project_id: p.row.project_id, name: p.row.name, on: on.has(p.row.project_id) }]));
  return { result: { ok: true, items, next_cursor: page.next_cursor }, writes: [] };
}

// 見えないプロジェクトは、無いのと同じ 404 not_found。後の値が今と同じなら何も書かない
export async function updateDeveloperMode(ctx: HandlerContext, me: Owner, visible: readonly Id<"prj">[], { project_id, on }: { readonly project_id: Id<"prj">; readonly on: boolean }): Promise<HandlerOutput> {
  if (!visible.includes(project_id)) return { result: failed(404, "not_found"), writes: [] };
  const mark = await readMark(ctx.db);
  if (mark === null) throw new Error("SaaS オーナーがいるのに、付けた印の行が無い");
  const modes = await developerModesOf(ctx.db, me.person);
  const current = modes.find(({ row }) => row.project_id === project_id);
  const result = { ok: true, item: { project_id, on } } as const;
  if (on === (current !== undefined)) return { result, writes: [] };
  if (on && modes.length >= DEVELOPER_MODES_MAX) return { result: failedAtLimit(409, "developer_mode_limit", modes.length, DEVELOPER_MODES_MAX), writes: [] };
  const writes =
    current !== undefined
      ? [deleteDeveloperMode(current, "rebuild")]
      : [
          putIfAbsent({ table: "saas", item: rowToCreate(developerModeCodec, { user_id: me.person, project_id, added_at: ctx.clock.iso() }), onConflict: "rebuild" }),
          // 並んだ「SaaS オーナーを外す」が、この行を読まずに確定して残すことを防ぐ
          countBy(mark, 0, "rebuild"),
        ];
  return withOwnerCheck(me, { result, writes, auditSaas: [{ kind: "developer_mode", user_id: me.person, project_id, before: !on, after: on }] });
}
