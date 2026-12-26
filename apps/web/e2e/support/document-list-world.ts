import { humanLine, listOf, type LocalWorld, newWorld, pushLines, sessionRow } from "./local-server.ts";

// 文書の一覧の e2e（document-list.spec.ts・document-narrow.spec.ts）が使う、2 つのプロジェクトの文書と 4 つの会話

type Row = Record<string, unknown>;
export const WEB = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
export const API = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
// 会話のセッションにはあるが、projects.list には無い、見られないプロジェクト
export const HIDDEN = "prj_01935b4e-7c2a-7d10-8f3e-00000000a013";
export const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const REPORT = "doc_01935b4e-7c2a-7d10-8f3e-00000000c001";
const COMMIT = "a".repeat(40);
const AT = new Date(Date.now() - 60_000).toISOString();
export const NAMES: Record<string, string> = { [WEB]: "acme-web", [API]: "acme-api" };
const REPOSITORIES: Record<string, string[]> = { [WEB]: ["acme/web", "acme/ui"], [API]: ["acme/api"] };

export const docs = (project: string, query = "") => `/p/${project}/docs${query === "" ? "" : `?${query}`}`;
const entry = (path: string, title: string, over: Row = {}): Row => ({ kind: "document", depth: 0, title, path, format: "markdown", size: 100, listed: true, changed: false, ...over });
const containerIdOf = (n: number) => `ses_01935b4e-7c2a-7d10-8f3e-00000000e40${n}`;
const talkOf = (n: number) => sessionRow({ container_id: containerIdOf(n), place: { name: `dev-${n}` }, session_id: `organizer-${n + 1}`, name: `会話 ${n + 1}` });
const containerOf = (n: number, project_id: string): Row => ({
  machine_id: sessionRow()["machine_id"], session_id: containerIdOf(n), project_id, repository: "acme/web", branch: null, name: `会話 ${n + 1}`, short_id: n + 1, repository_facts: null, consultation: null,
  continued_run: null, dismissed_runs: [], dismissed_items: [], state: "running", step: null, problem: null, unsaved: null, created_at: AT, updated_at: AT, approvals_mark: "0123456789abcdef",
});

export const talkTo = (n: number) => `/m/${String(sessionRow()["machine_id"])}/c/${containerIdOf(n)}/sessions/organizer-${n + 1}`;

/** 会話 1 と 2 は acme-web、3 は acme-api、4 は見られないプロジェクトのセッション */
export function worldOf(): LocalWorld {
  const world = newWorld({ session: talkOf(0), others: [talkOf(1), talkOf(2), talkOf(3)] });
  pushLines(world, [humanLine(1)]);
  const documentsOf = (repository: unknown, ref: unknown): Row[] => {
    if (repository === "acme/ui") return [entry("docs/button.md", "ボタン")];
    if (repository === "acme/api") return [entry("docs/api.md", "API の一覧")];
    if (ref === "tag:v1.0") return [entry("docs/design.md", "設計 v1.0")];
    return [entry("docs/plan.md", "計画"), entry("docs/design.md", "設計", { changed: ref === "pr:7" })];
  };
  world.replies = {
    "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]),
    "projects.list": listOf([WEB, API].map((project_id) => ({ project_id, team_id: TEAM, name: NAMES[project_id], shared_document_repository: null }))),
    "session_containers.list": listOf([containerOf(0, WEB), containerOf(1, WEB), containerOf(2, API), containerOf(3, HIDDEN)]),
    "repositories.list": ({ project_id }: Row) =>
      listOf((REPOSITORIES[String(project_id)] ?? []).map((github_repo, i) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-0000000${String(project_id).slice(-3)}${i}0`, project_id, github_repo, primary: i === 0, added_at: AT, doc_branch: null, doc_paths: ["docs"] }))),
    "documents.list": ({ project_id, repository, ref }: Row) => {
      const set = { project_id, branch: ref === undefined ? "main" : null, commit: COMMIT, committed_at: AT, pull_request: null, outline_errors: [], truncated: false, untitled: 0 };
      if (repository === "shared_documents") return listOf([{ ...set, repository: "acme/shared-documents", private: true, documents: [entry(`${String(project_id)}/${REPORT}/index.md`, `${NAMES[String(project_id)]} の報告`, { updated_at: AT })] }]);
      return listOf([{ ...set, repository, documents: documentsOf(repository, ref), ...(ref === "pr:7" ? { pull_request: { number: 7, from_fork: false, changes_truncated: false } } : {}) }]);
    },
    "documents.get": ({ project_id, path, document_id, repository }: Row) => ({ ok: true, item: { project_id, repository: repository ?? "acme/shared-documents", commit: COMMIT, path: path ?? `${String(project_id)}/${REPORT}/index.md`, format: "markdown", text: `# ${String(path ?? "報告")} の本文`, ...(document_id === undefined ? {} : { title: "報告", updated_at: AT }) } }),
    "documents.history": ({ project_id }: Row) => ({ ok: true, item: { project_id, repository: "acme/shared-documents", document_id: REPORT, versions: [{ commit: COMMIT, committed_at: AT, deleted: false }] } }),
  };
  return world;
}
