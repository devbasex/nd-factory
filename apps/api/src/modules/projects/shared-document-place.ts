import { projectCodec, type ProjectRow } from "@nd-factory/contracts/rows/projects";
import { replaceRead } from "@nd-factory/core/conditional-write";
import type { Handler, HandlerContext, HandlerOutput } from "@nd-factory/core/dispatch";
import { failed } from "../teams/rules.ts";
import type { ProjectModuleDeps } from "./index.ts";
import { allowedRepositories, defersRepositories } from "./installations.ts";
import { isRegisteredIn, ownedProject, workRepositoryNameOf } from "./rows.ts";

// shared_document_places.update。共有文書の置き場を決める・外す（docs/nd-factory/detail/projects.md の「共有文書の置き場」）

const refuse = (reason: string): HandlerOutput => ({ result: failed(409, reason), writes: [] });

type Place = NonNullable<ProjectRow["shared_documents"]>;
type Asked = { readonly teamId: string; readonly person: string; readonly name: string };

// 置き場にしてよいリポジトリ。してはいけなければ、その理由。リポジトリの確かめを確定に任せるときは null
async function placeOf(deps: ProjectModuleDeps, ctx: HandlerContext, { teamId, person, name }: Asked): Promise<Place | string | null> {
  const found = (await allowedRepositories(deps, ctx, teamId, person)).get(name);
  if (found === undefined && !defersRepositories(deps, ctx)) return "repository_not_allowed";
  if (found?.private === false) return "repository_not_private";
  if (name === (await workRepositoryNameOf(ctx.db, person))) return "repository_is_work";
  if (await isRegisteredIn(ctx.db, await deps.visibleProjects(ctx.principal), name)) return "repository_in_project";
  return found === undefined ? null : { github_repo: found.name, installation_id: found.installationId };
}

export const sharedDocumentPlacesUpdateHandler =
  (deps: ProjectModuleDeps): Handler =>
  async (raw, ctx) => {
    const item = raw as { readonly project_id: string; readonly github_repo: string | null; readonly version: number };
    const owned = await ownedProject(ctx, item.project_id);
    if (!owned.ok) return owned.refused;
    const { project, teamId, person } = owned;
    if (project.row.version !== item.version) return refuse("version_mismatch");
    const place = item.github_repo === null ? undefined : await placeOf(deps, ctx, { teamId, person, name: item.github_repo.toLowerCase() });
    if (typeof place === "string") return refuse(place);
    const result = { ok: true, item: { project_id: item.project_id, version: project.row.version + 1 } } as const;
    // 確かめていないリポジトリの行は組まない
    if (place === null) return { result, writes: [] };
    const { shared_documents: _before, ...rest } = project.row;
    const next: ProjectRow = place === undefined ? rest : { ...rest, shared_documents: place };
    // リポジトリの登録も同じ行の版を上げるので、並んだ登録と置き場は片方だけが通る
    const write = replaceRead({ table: "projects", codec: projectCodec, read: project, next, onConflict: "version_mismatch" });
    return { result, writes: [write, owned.seatCheck] };
  };
