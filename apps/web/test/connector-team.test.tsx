// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import { NewSessionDialog, NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { NO_FEED, type SessionFeed } from "../src/screens/local/session-feed.ts";
import { handlerOf, rowsReady, settingsScreen } from "./support/project-settings-world.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, digested, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// ミッションのセッションがコネクタに使うチームを選ぶ欄（#4196）

const [TEAM_A, TEAM_B] = ["team_01935b4e-7c2a-7d10-8f3e-00000000a001", "team_01935b4e-7c2a-7d10-8f3e-00000000a002"];
const [WEB, HOME] = ["prj_01935b4e-7c2a-7d10-8f3e-00000000a101", "prj_01935b4e-7c2a-7d10-8f3e-00000000a103"];
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const ON = new Map([["connectors", true]]);
const OFF = new Map([["connectors", false]]);
const FIELD = "外部サービスに使うチーム";
const teamsOf = (...ids: readonly (string | undefined)[]) => ids.map((team_id) => ({ team_id, name: team_id === TEAM_A ? "acme" : "acme-lab", my_role: "member" }));

const FEED = {
  ...NO_FEED,
  kind: "ready",
  projectsRead: "read",
  teams: teamsOf(TEAM_A, TEAM_B),
  machines: [{ machine_id: MACHINE, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, cloud_tokens: true, handoff: true, containers: "ready", enabled_team_ids: null, free_memory_bytes: 4 * 1024 ** 3, places: [] }],
  projects: [{ project_id: WEB, team_id: TEAM_A, name: "acme-web" }, { project_id: HOME, team_id: TEAM_A, name: "ndf-home" }],
  repositories: [{ project_id: WEB, github_repo: "acme/web", primary: true }, { project_id: HOME, github_repo: "acme/ndf-home", primary: true }],
} as unknown as SessionFeed;

const labels = (host: HTMLElement) => [...host.querySelectorAll("label")].map((label) => label.textContent);
const field = (host: HTMLElement) => {
  const label = [...host.querySelectorAll("label")].find(({ textContent }) => textContent === FIELD);
  return label === undefined ? null : host.querySelector<HTMLSelectElement>(`#${CSS.escape(label.htmlFor)}`);
};
const pick = (select: HTMLSelectElement | null, value: string) =>
  act(() => {
    select!.value = value;
    select!.dispatchEvent(new Event("change", { bubbles: true }));
  });

async function open(kind: "mission" | "project", flags: ReadonlyMap<string, boolean> = ON) {
  const started = () => ({ ok: true, item: { session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410", state: "preparing" } });
  const list = () => ({ ok: true, items: [], next_cursor: null });
  const { client, calls } = clientOf({
    "users.get": () => ({ ok: true, item: { work_project_id: HOME } }),
    "ndf_auths.get": () => ({ ok: true, item: { statuses: ["github", "claude"].map((name) => ({ kind: name, name: null, state: "ready", usage_percent: null, resets_at: null })), reported_at: null, logins: [] } }),
    "repositories.get": () => ({ ok: true, item: { private: true } }),
    "session_handoffs.list": list,
    "session_clouds.list": list,
    "session_secrets.list": list,
    "session_containers.list": list,
    "session_containers.create": started,
    "consultations.create": started,
  });
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <NewSessionWriterContext value={{ client: client as never, io }}>
        <NewSessionDialog open onClose={() => {}} feed={FEED} teamId={null} owned={[]} kind={kind} />
      </NewSessionWriterContext>
    </FeatureFlagsContext>,
  );
  await settle();
  const start = async () => {
    click(buttonNamed(host, "開始"));
    await digested();
    await settle();
    return calls.filter(({ name }) => name === "consultations.create" || name === "session_containers.create").map(({ name, item }) => ({ name, team: item["connector_team_id"] }));
  };
  return { host, start };
}

beforeEach(() => installLocks());
afterEach(() => unmountAll());

describe("ミッションのセッションを始めるダイアログ", () => {
  it("初めの値は「なし」で、本人のチームが並び、選ばずに始めるとチームを送らない", async () => {
    const { host, start } = await open("mission");
    expect(field(host)?.selectedOptions[0]?.textContent).toBe("なし");
    expect([...field(host)!.options].map(({ value, textContent }) => [value, textContent])).toEqual([["", "なし"], [TEAM_A, "acme"], [TEAM_B, "acme-lab"]]);
    expect(await start()).toEqual([{ name: "consultations.create", team: undefined }]);
  });

  it("選んだチームを、開始の要求に入れる", async () => {
    const { host, start } = await open("mission");
    pick(field(host), TEAM_B!);
    expect(field(host)?.value).toBe(TEAM_B);
    expect(await start()).toEqual([{ name: "consultations.create", team: TEAM_B }]);
  });

  it("トグル connectors が Off の人には、欄を出さない", async () => {
    expect(field((await open("mission", OFF)).host)).toBeNull();
  });
});

describe("プロジェクトの側", () => {
  it("プロジェクトのセッションを始めるダイアログの欄は、トグルが On でも増えない。ミッションで選んだチームも送らない", async () => {
    const before = labels((await open("project", OFF)).host);
    unmountAll();
    const { host, start } = await open("project");
    expect(before).toContain("ブランチ");
    expect(labels(host)).toEqual(before);

    click(buttonNamed(host, "ミッションモード（リポジトリ外の作業）"));
    await settle();
    pick(field(host), TEAM_B!);
    click(buttonNamed(host, "プロジェクト（リポジトリの開発）"));
    await settle();
    expect(await start()).toEqual([{ name: "session_containers.create", team: undefined }]);
  });

  it("プロジェクトの設定の欄は、トグルが On でも増えず、アカウントグループもコネクタに使うチームも選ばせない", async () => {
    const shown = async (flags: ReadonlyMap<string, boolean>) => {
      const { host } = settingsScreen(handlerOf(), { flags });
      await rowsReady(host);
      const found = labels(host);
      unmountAll();
      return found;
    };
    const on = await shown(ON);
    expect(on.length).toBeGreaterThan(0);
    expect(on).toEqual(await shown(OFF));
    expect(on.filter((label) => label === FIELD || label?.includes("アカウントグループ"))).toEqual([]);
  });
});
