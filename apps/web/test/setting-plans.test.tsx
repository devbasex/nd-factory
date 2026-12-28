import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { keptDrafts } from "../src/screens/local/kept-draft.ts";
import { SettingPlans } from "../src/screens/local/setting-plans.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 会話の末尾の、設定の案のカード（docs/nd-factory/mission-setting-plans.md）。案を出してから確定するまでの通しは e2e/setting-plans.spec.ts が見る

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const TEAM = id("team", "a001");
const LAB = id("team", "a002");
const WORK = id("prj", "a102");
const PLAN = id("spl", "f601");
const FRAME = { projectNames: new Map(), projectTeams: new Map(), teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }], role: () => "owner" } as unknown as FrameState;

const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const NAMES = { team: null, project: null, machine: null };
const entry = (change: Row, before: Row = {}, names: Row = {}): Row => ({ change, before, names: { ...NAMES, ...names }, state: "open" });
const INVITE = { kind: "invitation_create", team_id: TEAM, email: "ops@example.com", role: "member" };
const INVITE_TITLE = "ops@example.com をチーム「acme」に招待（メンバー）";
const inviting = () => entry(INVITE, {}, { team: "acme" });
const archiving = () => entry({ kind: "project_archive", project_id: WORK }, { name: "acme-web" }, { project: "acme-web" });

type Options = { allowed?: string[]; refused?: { index: number; reason: string } };
async function open(changes: Row[], { allowed = [], refused }: Options = {}) {
  let rows = changes;
  const { client, calls } = clientOf({
    "setting_plans.list": () => list([{ plan_id: PLAN, machine_id: MACHINE, session_id: SESSION, direct: false, changes: rows, created_at: "2026-01-02T23:59:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }]),
    "github_installations.list": () => list([{ installation_id: 1001, team_id: TEAM, account: "acme", state: "active", repositories: allowed, private_repositories: [], readers: null }]),
    "setting_plans.apply": (item) => {
      if (refused?.index === item["index"]) return { ok: false, status: 403, reason: refused!.reason };
      rows = rows.map((row, index) => (index === item["index"] ? { ...row, state: "applied" } : row));
      return { ok: true, item: { plan_id: PLAN, index: item["index"] } };
    },
  });
  const { host } = render(<SettingPlans client={client as unknown as RouteClient<"R17">} io={io} frame={FRAME} machineId={MACHINE} sessionId={SESSION} ready kept={keptDrafts(sessionStorage, "usr_example-a", "talk")} onShown={() => {}} />);
  await settle();
  return { host, applied: () => calls.filter(({ name }) => name === "setting_plans.apply").map(({ item }) => item) };
}
const titles = (host: HTMLElement) => [...host.querySelectorAll('input[type="checkbox"]')].map((box) => (box as HTMLInputElement).labels?.[0]?.textContent);
const confirm = async (host: HTMLElement, count: number) => {
  click(buttonNamed(host, `確定する（${count} 件）`));
  await settle();
};

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
});
afterEach(unmountAll);

describe("カードに出す変更", () => {
  it("要るリポジトリの一部しか許されていなければ、足りないものだけを示し、足りている変更は先に確定できる", async () => {
    const project = { kind: "project_create", name: "acme-docs", primary_repository: "acme/docs", sub_repositories: ["acme/site"] };
    const { host, applied } = await open([inviting(), entry(project)], { allowed: ["Acme/Docs"] });
    expect([...host.querySelectorAll('[data-part="plan-github"] li')].map((one) => one.textContent)).toEqual(["acme/site"]);
    await confirm(host, 1);
    expect(applied().map((item) => item["index"])).toEqual([0]);
  });

  it("割り当てと見られる範囲を変える変更（K6）と消すと戻せない変更（K7）のほかは、前に書いた行が残っていても出さず、番号は案の中のまま送る（#2541）", async () => {
    const former = [
      entry({ kind: "team_create", name: "acme-lab" }),
      entry({ kind: "team_rename", team_id: TEAM, name: "acme-lab" }, { name: "acme" }),
      entry({ kind: "project_create", team_change: 0, name: "acme-notes", primary_repository: "acme/notes" }),
      entry({ kind: "account", locale: "en" }, { locale: "ja" }),
      entry({ kind: "ndf_user_setting", key: "run.repairs", value: "3" }, { value: null }),
    ];
    expect((await open(former)).host.querySelector('[data-part="setting-plans"]')).toBeNull();
    const { host, applied } = await open([...former, inviting()]);
    expect(titles(host)).toEqual([INVITE_TITLE]);
    await confirm(host, 1);
    expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: former.length, change: INVITE })]);
  });

  it("PC から転送の案は件数だけを出し、登録先の置き場ごとの「シークレット」のページへ送る。会話からは確定できない", async () => {
    const target = (over: Row): Row => ({ candidate: 0, holder: "user", team_id: null, name: "ACME_API_TOKEN", project_ids: [], delivery: "ask", replace: false, note: "", ...over });
    const { host } = await open([entry({ kind: "secret_transfer", machine_id: MACHINE, scan_id: id("scn", "e901"), entries: [target({}), target({ candidate: 1, holder: "team", team_id: TEAM })] })]);
    expect(host.textContent).toContain("PC から転送の案が 2 件あります");
    expect(host.textContent).not.toContain("ACME_API_TOKEN");
    expect(host.querySelectorAll("button")).toHaveLength(0);
    expect([...host.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/me?item=secrets", `/t/${TEAM}?item=secrets`]);
  });

  it("対象の呼び名と変える前後の値を出し、戻せないことは戻せない変更にだけ書く", async () => {
    const { host, applied } = await open([
      entry({ kind: "project_transfer", project_id: WORK, to_team_id: LAB }, { name: "acme-web" }, { project: "acme-web", team: "acme-lab" }),
      entry({ kind: "project_transfer_accept", transfer_id: id("trf", "a401"), team_id: TEAM }, { name: "acme-api" }, { project: "acme-api", team: "acme" }),
      archiving(),
      entry({ kind: "shared_document_place", project_id: WORK, github_repo: "acme/shared" }, { github_repo: null }, { project: "acme-web" }),
      entry({ kind: "work_repository_create", team_id: LAB, github_repo: "acme/ndf-home" }, {}, { team: "acme-lab" }),
      entry({ kind: "work_repository_update", project_id: WORK, github_repo: "acme/home-next" }, { github_repo: "acme/ndf-home" }, { project: "ndf-home" }),
      entry({ kind: "work_repository_delete", project_id: WORK }, { github_repo: "acme/ndf-home" }, { project: "ndf-home" }),
    ]);
    const change = (kind: string) => host.querySelector(`[data-change="${kind}"]`)!;
    expect(change("project_transfer").textContent).toMatch(/acme-web.*acme-lab/);
    expect(change("project_transfer_accept").textContent).toMatch(/acme-api.*acme/);
    expect(change("work_repository_create").textContent).toContain("チーム「acme-lab」に、ndf-home として acme/ndf-home を登録");
    expect(change("work_repository_update").textContent).toContain("リポジトリ: acme/ndf-home → acme/home-next");
    expect(change("shared_document_place").textContent).toContain("リポジトリ: なし → acme/shared");
    expect([...host.querySelectorAll('[data-part="lost"]')].map((lost) => lost.closest("[data-change]")!.getAttribute("data-change"))).toEqual(["project_archive", "work_repository_update", "work_repository_delete"]);
    expect(applied()).toEqual([]);
    await confirm(host, 7);
    expect(applied().map((item) => item["index"])).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });
});

it("権限の無い変更は、理由を出してそこで止まり、残りを送らない", async () => {
  const { host, applied } = await open([inviting(), archiving(), inviting()], { refused: { index: 1, reason: "role_insufficient" } });
  await confirm(host, 3);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("この操作をする役割がありません");
  expect(applied().map((item) => item["index"])).toEqual([0, 1]);
  expect(host.querySelectorAll('[data-state="open"]')).toHaveLength(2);
});
