import { createHash } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listOf, type LocalWorld } from "../e2e/support/local-server.ts";
import { CHANGE, changesOf, MACHINE, ndfSettingsWorld, PROJECT, pull, SES } from "../e2e/support/ndf-settings-world.ts";
import { all, button, field, link, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// プロジェクトの設定の「セッションのイメージ」（#1576。docs/nd-factory/detail/project-images.md の「編集のしかた」）。主リポジトリの .ndf/session.Dockerfile を、
// ndf設定のリポジトリの変更と同じ経路で Pull Request にする。守りの決まりの 1 つずつは packages/core の session-dockerfile.test.ts が見る

const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PAGE = `/p/${PROJECT}/settings?item=session-image`;
const DOCKERFILE = "FROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get update && apt-get install -y graphviz\n";
const CURRENT = "FROM ${ND_SESSION_IMAGE}\nRUN echo current\n";

const section = () => one('main [data-section="session-image"]');
const dockerfile = () => field(".ndf/session.Dockerfile の中身", section()) as HTMLTextAreaElement;
const create = () => button("Pull Request を作成", section());
const says = (part: string, text: string) => settle(() => expect(textOf(one(`[data-part="${part}"]`, section()))).toContain(text));
const sent = (world: LocalWorld) => world.calls.filter((call) => call.name === "ndf_setting_pulls.create").map((call) => call.item);

function worldOf(replies: LocalWorld["replies"] = {}): LocalWorld {
  const world = ndfSettingsWorld();
  Object.assign(world.replies, {
    "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: null } },
    "teams.get": { ok: true, item: { team_id: TEAM, name: "acme", version: 1, created_at: "2026-01-01T00:00:00.000Z" } },
    ...Object.fromEntries(["seats.list", "invitations.list", "project_transfers.list", "given_secrets.list", "secrets.list", "github_installations.list"].map((op) => [op, listOf([])])),
    ...replies,
  });
  return world;
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await openWorld(PAGE, worldOf());
  await until(() => void section(), 50_000);
  await closeApp();
}, 60_000);
afterEach(closeApp);

describe("セッションのイメージ", () => {
  it("書いた Dockerfile を、確かめのモーダルを出さずに、主リポジトリのセッションの PC から Pull Request にする", async () => {
    const world = worldOf();
    await openWorld(PAGE, world);
    await on(dockerfile).fill(DOCKERFILE);
    await on(create).click();
    noDialog();
    await settle(() => expect(sent(world)).toEqual([expect.objectContaining({ project_id: PROJECT, machine_id: MACHINE, place: SES, changes: [], dockerfile: { content: DOCKERFILE, expected: null } })]));
    await settle(() => expect(textOf(section())).toContain("変更を受け付けました。PC が Pull Request を作成します"));
  });

  it("PC が作った Pull Request の状態と番号のリンクを出す", async () => {
    await openWorld(PAGE, worldOf({ "ndf_setting_changes.get": changesOf([], { pulls: [pull({ changes: [], dockerfile: "write", state: "open", number: 42 })] }) }));
    await says("session-image-pull", "Pull Request で変更中");
    expect(link("#42", section()).getAttribute("href")).toBe("https://github.com/acme/web/pull/42");
  });

  it("守りの決まりに外れた Dockerfile は、外れた行と決まりを出し、送らない", async () => {
    const world = worldOf();
    await openWorld(PAGE, world);
    await on(dockerfile).fill("FROM alpine\nONBUILD RUN echo x\n");
    await on(create).click();
    await says("session-image-violations", "1 行目: FROM は ${ND_SESSION_IMAGE} か、前の段の名前にしてください");
    await says("session-image-violations", "2 行目: ONBUILD は使えません");
    expect(sent(world)).toEqual([]);
  });

  it("見ていた中身と違えば今の中身を出し、そこから編集して、その要約値を添えて作り直す", async () => {
    const world = worldOf({ "ndf_setting_changes.get": changesOf([], { pulls: [pull({ change_id: CHANGE, changes: [], dockerfile: "write", state: "conflict", number: null, dockerfile_conflict: { current: CURRENT } })] }) });
    await openWorld(PAGE, world);
    await says("session-image-conflict", "RUN echo current");
    await on(() => button("今の中身から編集する", section())).click();
    await settle(() => expect(dockerfile().value).toBe(CURRENT));
    await on(dockerfile).fill(`${CURRENT}RUN echo more\n`);
    await on(create).click();
    const expected = createHash("sha256").update(CURRENT).digest("hex");
    await settle(() => expect(sent(world)).toEqual([expect.objectContaining({ dockerfile: { content: `${CURRENT}RUN echo more\n`, expected } })]));
  });

  it("主リポジトリのセッションが無ければ、始めるよう案内し、編集の欄を出さない", async () => {
    await openWorld(PAGE, worldOf({ "session_containers.list": listOf([]) }));
    await says("session-image-no-session", "acme/web のセッション（相談でないもの）を始めると");
    expect(all("textarea", section())).toEqual([]);
  });

  it("メンバーには項目を出さない", async () => {
    await openWorld(PAGE, worldOf({ "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "member" }]) }));
    await settle(() => expect(textOf(one('main [data-settings="projects"] [data-item="name"]'))).toContain("acme-web"));
    expect(all('main [data-section="session-image"]')).toEqual([]);
  });
});
