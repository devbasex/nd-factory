import type { Page } from "@playwright/test";
import { listOf, type LocalWorld, sessionRow } from "./local-server.ts";

// 共有文書で選んだ要素を添える先の会話（docs/nd-factory/element-pick.md）。文書と同じプロジェクトの、動いているセッションの会話を開いてから文書へ移る

const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e451";
const AT = "2026-01-02T03:04:05.000Z";

/** 会話の名前。セッションの一覧と、添える先の文に出る */
export const TALK_NAME = "注文のページ";
const session = sessionRow({ container_id: CONTAINER, place: { name: "acme-web" } });
export const talkPath = `/m/${String(session["machine_id"])}/c/${CONTAINER}/sessions/${String(session["session_id"])}`;

/** world の会話を、プロジェクト projectId のセッションの会話にする */
export function talkIn(world: LocalWorld, projectId: string, state = "running"): void {
  world.session = session;
  world.replies["session_containers.list"] = listOf([
    {
      machine_id: session["machine_id"], session_id: CONTAINER, project_id: projectId, repository: "acme/web", branch: null, name: TALK_NAME, short_id: 4, repository_facts: null, consultation: null,
      continued_run: null, dismissed_runs: [], dismissed_items: [], state, step: null, problem: null, unsaved: null, created_at: AT, updated_at: AT, approvals_mark: "0123456789abcdef",
    },
  ]);
}

/** フロントを読み直さずに、フロントの中の URL へ移る。key は移るたびに替える。同じだと、パネルの配置が新しい移動と見なさない */
export const moveTo = (page: Page, path: string): Promise<void> =>
  page.evaluate((to) => {
    history.pushState({ key: `move-${history.length}` }, "", to);
    dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
  }, path);
