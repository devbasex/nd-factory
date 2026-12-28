import type { PluginScope } from "@nd-factory/contracts/rows/users";

// 選択を使う範囲の判定と組み替え（docs/nd-factory/plugins.md の「委任の範囲」）。表にも GitHub にも触れない

type ProjectIds = ReadonlySet<string>;
type Ids = Extract<PluginScope, { kind: "selected" }>["project_ids"];

const mapIds = (scope: PluginScope, change: (ids: Ids) => Ids): PluginScope =>
  scope.kind === "all" ? { kind: "all", excluded_project_ids: change(scope.excluded_project_ids) } : { kind: "selected", project_ids: change(scope.project_ids) };

// 選択を、そのプロジェクトで使うか。だれがどの経路で足したかは見ない
export const isInScope = (scope: PluginScope, projectId: string): boolean => (scope.kind === "all" ? !scope.excluded_project_ids.includes(projectId) : scope.project_ids.includes(projectId));

// 本人に見えなくなったプロジェクトを並びから除く。並びが空になっても、形は変えない
export const withoutUnseen = (scope: PluginScope, visible: ProjectIds): PluginScope => mapIds(scope, (ids) => ids.filter((id) => visible.has(id)));

// 委任の範囲の外では効かないか。これから作るプロジェクトにも効く「すべて」の形は、いつも偽
export const staysWithin = (scope: PluginScope, shown: ProjectIds): boolean => scope.kind === "selected" && scope.project_ids.every((id) => shown.has(id));

// これから作るプロジェクトでも使うかを変える。今使うプロジェクトは変わらない
export function withFuture(scope: PluginScope, future: boolean, visible: ProjectIds): PluginScope {
  if (future === (scope.kind === "all")) return scope;
  const ids = [...visible] as Ids;
  return future ? { kind: "all", excluded_project_ids: ids.filter((id) => !isInScope(scope, id)) } : { kind: "selected", project_ids: ids.filter((id) => isInScope(scope, id)) };
}

// 使うプロジェクトを入れるか外す。両方にあるものは入れる
export function withProjects(scope: PluginScope, add: Ids, remove: Ids): PluginScope {
  const [on, off] = scope.kind === "all" ? [remove.filter((id) => !add.includes(id)), add] : [add, remove.filter((id) => !add.includes(id))];
  return mapIds(scope, (ids) => [...new Set([...ids.filter((id) => !off.includes(id)), ...on])]);
}
