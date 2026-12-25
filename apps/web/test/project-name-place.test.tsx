import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buttonNamed, click, typeInto, unmountAll } from "./support/render.tsx";
import { handlerOf, INSTALLATIONS, list, net, pressQuick, PROJECT, PROJECT_ID, resetBrowser, type Row, rowsReady, section, settingsScreen, until } from "./support/project-settings-world.tsx";

// プロジェクトの設定の名前と共有文書の置き場の、保存の結果と「元に戻す」（docs/nd-factory/project-settings.md の「保存と元に戻す」。#2448）

beforeEach(resetBrowser);
afterEach(unmountAll);

const VERSION = PROJECT["version"] as number;
const NAME = PROJECT["name"] as string;

/** 送った変更が効き、版の合わない変更を断る作り物のサーバー。fail は、次の書き込みの応答を決める */
function server(over: Row = {}) {
  const state: { project: Row; fail: Row | null } = { project: { ...PROJECT, ...over }, fail: null };
  const change = (fields: Row) => (state.project = { ...state.project, ...fields, version: (state.project["version"] as number) + 1 });
  const write = (fields: (item: Row) => Row) => (item: Row) => {
    const { fail } = state;
    state.fail = null;
    if (fail !== null) return { ok: false, ...fail };
    if (item["version"] !== state.project["version"]) return { ok: false, status: 409, reason: "version_mismatch" };
    return { ok: true, item: { project_id: PROJECT_ID, version: change(fields(item))["version"] } };
  };
  const handler = handlerOf({
    "projects.get": () => ({ ok: true, item: state.project }),
    "projects.update": write((item) => ({ name: item["name"] })),
    "shared_document_places.update": write((item) => ({ shared_document_repository: item["github_repo"] })),
    "github_installations.list": () => list([{ ...INSTALLATIONS[0]!, state: "active", repositories: ["acme/shared", "acme/reports"], private_repositories: ["acme/shared", "acme/reports"], readers: 3 }]),
  });
  return { state, change, handler };
}

async function open(world: ReturnType<typeof server>) {
  const view = settingsScreen(world.handler);
  await rowsReady(view.host);
  const row = (id: string) => view.host.querySelector<HTMLElement>(`[data-item="${id}"]`)!;
  const below = (id: string) => row(id).querySelector<HTMLElement>('[data-part="below"]');
  return {
    ...view,
    row,
    below,
    said: (id: string, role: "status" | "alert") => below(id)?.querySelector(`[role="${role}"]`)?.textContent ?? "",
    value: (id: string) => row(id).querySelector(".nd-settings-name small")?.textContent,
    quick: (id: string) => row(id).querySelector('[data-part="quick"] button'),
    field: () => section(view.host, "name").querySelector("input"),
  };
}
type Page = Awaited<ReturnType<typeof open>>;

function rename(page: Page, name: string) {
  pressQuick(page.host, "name");
  typeInto(page.field(), name);
  click(buttonNamed(section(page.host, "name"), "保存"));
}
async function choosePlace(page: Page, repository: string) {
  pressQuick(page.host, "shared-documents");
  const radio = () => page.row("shared-documents").querySelector(`input[value="${repository}"]`);
  await until(() => expect(radio()).not.toBeNull());
  click(radio());
  await until(() => expect(buttonNamed(page.row("shared-documents"), "このリポジトリを使用")).toBeDefined());
  click(buttonNamed(page.row("shared-documents"), "このリポジトリを使用"));
}
const undo = (page: Page, id: string) => buttonNamed(page.row(id), "元に戻す");

describe("名前", () => {
  it("読む形で出し、「編集」で開いた欄は、変えるまで保存できない。保存すると読む形に戻り、「元に戻す」で前の名前を保存した後の版で送る", async () => {
    const page = await open(server());
    expect(page.field()).toBeNull();
    pressQuick(page.host, "name");
    expect(page.field()).toBe(document.activeElement);
    expect(buttonNamed(section(page.host, "name"), "保存")?.disabled).toBe(true);
    rename(page, "acme-web-2");
    await until(() => expect(page.said("name", "status")).toBe("名前を変更しました"));
    expect([page.field(), page.value("name")]).toEqual([null, "acme-web-2"]);
    expect(document.activeElement).toBe(page.quick("name"));

    click(undo(page, "name"));
    expect(document.activeElement).toBe(page.quick("name"));
    await until(() => expect(page.said("name", "status")).toBe("名前を元に戻しました"));
    expect(page.named("projects.update").map((c) => c.item)).toEqual([
      { project_id: PROJECT_ID, name: "acme-web-2", version: VERSION },
      { project_id: PROJECT_ID, name: NAME, version: VERSION + 1 },
    ]);
    expect(page.value("name")).toBe(NAME);
    expect(undo(page, "name")).toBeUndefined();
  });

  it("「キャンセル」は送らずに読む形へ戻し、書きかけは「入力に戻る」で開き直せる", async () => {
    const page = await open(server());
    pressQuick(page.host, "name");
    typeInto(page.field(), "acme-web-2");
    click(buttonNamed(section(page.host, "name"), "キャンセル"));
    expect(page.field()).toBeNull();
    expect(section(page.host, "name").querySelector('[data-part="name"]')?.textContent).toBe(NAME);
    click(buttonNamed(section(page.host, "name"), "入力に戻る"));
    expect(page.field()?.value).toBe("acme-web-2");
    expect(page.field()).toBe(document.activeElement);
    expect(page.named("projects.update")).toHaveLength(0);
  });

  it("保存できなければ、理由を出し、入力を残す", async () => {
    const world = server();
    const page = await open(world);
    world.state.fail = { status: 403, reason: "forbidden" };
    rename(page, "acme-web-2");
    await until(() => expect(page.said("name", "alert")).toContain("保存できませんでした。前のままです。"));
    expect([page.field()?.value, page.value("name")]).toEqual(["acme-web-2", NAME]);
  });

  it("ほかで先に変わっていれば、送り直さずに今の名前を出し、入力を残す", async () => {
    const world = server();
    const page = await open(world);
    world.change({ name: "acme-other" });
    rename(page, "acme-web-2");
    await until(() => expect(page.said("name", "alert")).toContain("ほかの端末か人が先に変更しました"));
    expect(page.named("projects.update")).toHaveLength(1);
    expect([page.field()?.value, page.value("name")]).toEqual(["acme-web-2", "acme-other"]);
  });

  it("「元に戻す」の前にほかで変わっていれば、送り直さずに今の名前を出す", async () => {
    const world = server();
    const page = await open(world);
    rename(page, "acme-web-2");
    await until(() => expect(undo(page, "name")).toBeDefined());
    world.change({ name: "acme-other" });
    click(undo(page, "name"));
    await until(() => expect(page.said("name", "alert")).toContain("ほかの端末か人が先に変更しました"));
    expect(page.named("projects.update")).toHaveLength(2);
    expect([world.state.project["name"], page.value("name")]).toEqual(["acme-other", "acme-other"]);
  });

  it("つながらなければ、「保存」を押せない", async () => {
    const page = await open(server());
    pressQuick(page.host, "name");
    net.online = false;
    typeInto(page.field(), "acme-web-2");
    expect(buttonNamed(section(page.host, "name"), "保存")?.disabled).toBe(true);
  });
});

describe("共有文書の置き場", () => {
  it("決めると選ぶ欄を閉じ、文書が移らないことを結果に添える。「元に戻す」で前の置き場を、保存した後の版で送る", async () => {
    const page = await open(server({ shared_document_repository: "acme/reports" }));
    await choosePlace(page, "acme/shared");
    await until(() => expect(page.said("shared-documents", "status")).toMatch(/^共有文書の置き場を設定しました.*前のリポジトリへ移りません$/));
    expect(page.row("shared-documents").querySelector("input")).toBeNull();
    expect(page.value("shared-documents")).toBe("acme/shared");

    click(undo(page, "shared-documents"));
    expect(document.activeElement).toBe(page.quick("shared-documents"));
    await until(() => expect(page.said("shared-documents", "status")).toMatch(/元に戻しました.*前のリポジトリへ移りません$/));
    expect(page.named("shared_document_places.update").map((c) => c.item)).toEqual([
      { project_id: PROJECT_ID, github_repo: "acme/shared", version: VERSION },
      { project_id: PROJECT_ID, github_repo: "acme/reports", version: VERSION + 1 },
    ]);
    expect(page.value("shared-documents")).toBe("acme/reports");
  });

  it("設定の削除はすぐ保存し、「元に戻す」で前の置き場に戻す", async () => {
    const page = await open(server({ shared_document_repository: "acme/reports" }));
    click(buttonNamed(section(page.host, "shared-documents"), "設定を削除"));
    await until(() => expect(undo(page, "shared-documents")).toBeDefined());
    expect(page.value("shared-documents")).toBe("設定されていません");
    click(undo(page, "shared-documents"));
    await until(() => expect(page.said("shared-documents", "status")).toBe("共有文書の置き場の設定を元に戻しました"));
    expect(page.named("shared_document_places.update").map((c) => [c.item["github_repo"], c.item["version"]])).toEqual([[null, VERSION], ["acme/reports", VERSION + 1]]);
    expect(page.value("shared-documents")).toBe("acme/reports");
  });

  it.each([
    ["保存", false],
    ["「元に戻す」", true],
  ])("%sの前にほかで変わっていれば、送り直さずに今の置き場を出す", async (_label, undoing) => {
    const world = server({ shared_document_repository: "acme/reports" });
    const page = await open(world);
    const remove = () => click(buttonNamed(section(page.host, "shared-documents"), "設定を削除"));
    if (undoing) {
      remove();
      await until(() => expect(undo(page, "shared-documents")).toBeDefined());
    }
    world.change({ shared_document_repository: "acme/other" });
    if (undoing) click(undo(page, "shared-documents"));
    else remove();
    await until(() => expect(page.said("shared-documents", "alert")).toContain("ほかの端末か人が先に変更しました"));
    expect(page.named("shared_document_places.update")).toHaveLength(undoing ? 2 : 1);
    expect(page.value("shared-documents")).toBe("acme/other");
  });
});

it("名前に続けて置き場を変えると、前の結果の版で送り、結果は最後の 1 つだけを出す", async () => {
  const page = await open(server({ shared_document_repository: "acme/reports" }));
  rename(page, "acme-web-2");
  click(buttonNamed(section(page.host, "shared-documents"), "設定を削除"));
  await until(() => expect(undo(page, "shared-documents")).toBeDefined());
  expect(page.named("shared_document_places.update")[0]!.item).toMatchObject({ version: VERSION + 1 });
  expect(page.below("name")).toBeNull();
  expect(page.value("name")).toBe("acme-web-2");
});
