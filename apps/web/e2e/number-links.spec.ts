import { expect, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の発言の中の Issue と PR の番号のリンク（#1969）。見つける形ごとの行き先は test/github-ref.test.tsx と test/local-render.test.tsx が確かめ、
// ここは、会話のページが渡す主リポジトリと登録したリポジトリで決まる行き先と、押すと確認なしで新しいタブが開くことを確かめる

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e419";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
const AT = "2026-01-02T00:00:00.000Z";

const said = (type: "user" | "assistant", text: string) =>
  JSON.stringify({ type, uuid: `l-${type}`, timestamp: AT, message: type === "user" ? { role: type, content: text } : { id: "msg-1", role: type, model: "example-model", content: [{ type: "text", text }] } });
const repository = (n: number, github_repo: string) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-00000000a20${n}`, project_id: PROJECT, github_repo, primary: n === 1, added_at: AT, doc_branch: null, doc_paths: ["docs"] });

test("発言の番号が主リポジトリと登録したリポジトリを指し、押すと確認のダイアログなしで新しいタブに開く", async ({ page, context }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await context.route("https://github.com/**", (route) => route.fulfill({ contentType: "text/html", body: "<title>GitHub</title>" }));
  const status = { schema: 1, workspace: { repository: "acme/web", commit: "4e1c9a7" } };
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", status }) });
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([repository(1, "acme/web"), repository(2, "acme/plugins")]);
  world.replies["session_queues.list"] = listOf([]);
  world.replies["issue_candidates.list"] = listOf([]);
  world.replies["session_containers.list"] = listOf([
    { machine_id: MACHINE, session_id: SES, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: AT, updated_at: AT },
  ]);
  pushLines(world, [said("user", "plugins#7043 を見て"), said("assistant", "- #1968 を直しました\n- `#12` は対象外です")]);
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);

  const flow = page.locator("main .nd-chat-flow");
  await expect(flow.getByRole("link", { name: "plugins#7043" })).toHaveAttribute("href", "https://github.com/acme/plugins/issues/7043");
  await expect(flow.getByRole("link", { name: "#12" })).toHaveCount(0);
  const opened = context.waitForEvent("page");
  await flow.getByRole("link", { name: "#1968" }).click();
  await expect(await opened).toHaveURL("https://github.com/acme/web/issues/1968");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Claude がほかのリポジトリのフォルダーへ移っても、主リポジトリを指し続ける
  world.session = { ...world.session, status: { ...status, workspace: { repository: "acme/plugins", commit: "4e1c9a8" } } };
  pushLines(world, [said("assistant", "続けて #1970 を見ます").replace("l-assistant", "l-next").replace("msg-1", "msg-2")]);
  await expect(flow.getByRole("link", { name: "#1970" })).toHaveAttribute("href", "https://github.com/acme/web/issues/1970");
});
