import { afterEach, beforeEach, expect, it } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { projectsPath } from "../src/routes/route-table.ts";
import { ProjectNewScreen } from "../src/screens/project-new.tsx";
import { render, unmountAll } from "./support/render.tsx";
import { clientOf, deviceOf, frameOf, handlerOf, ioOf, resetBrowser, TEAM_A, until } from "./support/project-settings-world.tsx";

beforeEach(resetBrowser);
afterEach(unmountAll);

type Refusal = { ok: false; status: number; reason: string };

function newScreen(installations: () => Refusal) {
  const { client } = clientOf(handlerOf({ "github_installations.list": installations }));
  return render(<ProjectNewScreen client={client as RouteClient<"R27">} io={ioOf(deviceOf().device)} role="owner" frame={frameOf("owner")} self={null} params={{ teamId: TEAM_A }} list={projectsPath(TEAM_A)} />);
}

// 現状固定（#3300）。作成の欄を分ける前の、入力の欄を出さない状態ごとの中身とボタン
it.each<[string, () => Refusal, string, string[]]>([
  ["読めない", () => ({ ok: false, status: 503, reason: "unavailable" }), "error", ["もう一度", "閉じる"]],
  ["見つからない", () => ({ ok: false, status: 404, reason: "not_found" }), "notFound", ["閉じる"]],
])("GitHub App の導入が%sときは、読み込み中の後にその状態を出し、入力の欄と「作成」を出さない", async (_name, answer, state, buttons) => {
  const { host } = newScreen(answer);
  const shown = () => [host.querySelector("[data-state]")?.getAttribute("data-state"), [...host.querySelectorAll("button")].map((b) => b.textContent), host.querySelectorAll("input").length];
  expect(shown()).toEqual(["loading", ["閉じる"], 0]);
  await until(() => expect(shown()).toEqual([state, buttons, 0]));
});
