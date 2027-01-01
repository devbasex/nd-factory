import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient } from "../src/app/operations.ts";
import { SettingChanges } from "../src/screens/local/setting-changes.tsx";
import { click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 会話の末尾の、確認なしで変えた設定の行と「元に戻す」（issues/3877/design.md の「利用者から見た動き」）。戻してよいかの判定は apps/api の setting-changes.test.ts が見る

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const PROJECT = id("prj", "a102");
const [C1, C2, C3] = [id("scg", "f701"), id("scg", "f702"), id("scg", "f703")];
const row = (change_id: string, setting: Row, current: Row | null, over: Row = {}): Row => ({ change_id, session_id: SESSION, project_id: PROJECT, changed_by: "organizer", setting, current, changed_at: "2026-01-02T23:59:00.000Z", ...over });
const renamed = (change_id: string, before: string, after: string, current = after, over: Row = {}) => row(change_id, { kind: "project_rename", target_id: PROJECT, before: { name: before }, after: { name: after } }, { name: current }, over);
const place = (...doc_paths: string[]) => ({ doc_branch: null, doc_paths });
const NARROWED = { kind: "repository_documents", target_id: id("repo", "b001"), github_repo: "acme/docs", before: place("docs"), after: place("docs/guide", "docs/design") };

async function open(rows: Row[], { on = true, refused }: { on?: boolean; refused?: { reason: string; rows?: Row[] } } = {}) {
  let listed = rows;
  const { client, calls } = clientOf({
    "setting_changes.list": () => ({ ok: true, items: listed, next_cursor: null }),
    "setting_changes.revert": ({ change_id }) => {
      if (refused !== undefined) {
        listed = refused.rows ?? listed;
        return { ok: false, status: 409, reason: refused.reason };
      }
      const { before, after } = (listed.find((one) => one["change_id"] === change_id)!["setting"] as { before: { name: string }; after: { name: string } });
      listed = [renamed(C3, after.name, before.name, before.name, { changed_by: "person", reverts: change_id }), ...listed.map((one) => ({ ...one, current: before }))];
      return { ok: true, item: { change_id: C3, reverts: change_id, project_id: PROJECT, session_id: SESSION } };
    },
  });
  const { host } = render(
    <FeatureFlagsContext value={new Map([["session_settings", on]])}>
      <SettingChanges client={client as unknown as RouteClient<"R17">} io={io} machineId={MACHINE} sessionId={SESSION} returnTo="/" onShown={() => {}} />
    </FeatureFlagsContext>,
  );
  await settle();
  const lines = () => [...host.querySelectorAll("li")].map((one) => one.textContent);
  const undo = async () => {
    click(host.querySelector("li button"));
    await settle();
  };
  return { host, lines, undo, calls, reverts: () => calls.filter(({ name }) => name === "setting_changes.revert").map(({ item }) => item) };
}

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
});
afterEach(unmountAll);

describe("変えた設定の行", () => {
  it("前の値と新しい値と「元に戻す」が出て、押すと確認のダイアログなしで戻り、同じ行で元に戻したことが分かる", async () => {
    const { host, lines, undo, reverts } = await open([renamed(C1, "acme-site", "acme-shop")]);
    expect(lines()).toEqual(["名前: acme-site → acme-shop元に戻す"]);
    await undo();
    expect(reverts()).toEqual([expect.objectContaining({ change_id: C1 })]);
    expect(host.querySelector("dialog, [role=dialog], [role=alertdialog]")).toBeNull();
    expect(lines()).toEqual(["名前: acme-site → acme-shop元に戻しました"]);
  });

  it("文書の場所は、リポジトリと前後の置き場を出す。対象がもう無ければ、戻せないことを出して、ボタンを出さない", async () => {
    expect((await open([row(C1, NARROWED, NARROWED.after)])).lines()).toEqual(["acme/docs の文書の場所: docs → docs/guide docs/design元に戻す"]);
    expect((await open([row(C1, NARROWED, null)])).lines()).toEqual(["acme/docs の文書の場所: docs → docs/guide docs/design対象がもう無いため、元に戻せません"]);
  });

  it("押す間に別の変更があって断られたら、断られたことと今の値が同じ行で分かる", async () => {
    const { lines, undo } = await open([renamed(C1, "acme-site", "acme-shop")], { refused: { reason: "state_mismatch", rows: [renamed(C1, "acme-site", "acme-shop", "acme-later")] } });
    await undo();
    expect(lines()).toEqual([expect.stringMatching(/別の変更があったため、元に戻しませんでした.*今の値: acme-later/)]);
  });

  it("ほかの理由で断られたら、その理由の文を出し、「元に戻す」は残る", async () => {
    const { host, undo } = await open([renamed(C1, "acme-site", "acme-shop")], { refused: { reason: "role_insufficient" } });
    await undo();
    expect(host.querySelector('[role="alert"]')?.textContent).toBeTruthy();
    expect(host.querySelector("li button")?.getAttribute("aria-label")).toBe("元に戻す（名前: acme-site → acme-shop）");
  });

  it("戻しをさらに戻した変更は、新しい行として出す", async () => {
    const { lines } = await open([renamed(C3, "acme-site", "acme-shop", "acme-shop", { reverts: C2 }), renamed(C2, "acme-shop", "acme-site", "acme-shop", { reverts: C1 }), renamed(C1, "acme-site", "acme-shop")]);
    expect(lines()).toEqual(["名前: acme-site → acme-shop元に戻す", "名前: acme-site → acme-shop元に戻しました"]);
  });
});

describe("何も出さないとき", () => {
  it("変更の記録が無ければ、何も出さない", async () => {
    expect((await open([])).host.innerHTML).toBe("");
  });

  it("トグルが Off の間は、記録を読まず、何も出さない", async () => {
    const { host, calls } = await open([renamed(C1, "acme-site", "acme-shop")], { on: false });
    expect([host.innerHTML, calls]).toEqual(["", []]);
  });
});
