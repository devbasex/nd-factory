import transfersDoc from "@nd-factory/contracts/generated/dummy/project_transfers.list.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { onlyProject, useProjectsEntry } from "../src/screens/frame/projects-entry.ts";
import { ProjectsScreen } from "../src/screens/projects.tsx";
import { announceWritten } from "../src/screens/shared/stale-reads.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 設定の「プロジェクト」の、一覧（R27）の移管の受け入れと、タブとメニューの行き先

type Row = Record<string, unknown>;
const TRANSFERS = (transfersDoc as unknown as { normal: { items: Row[] }[] }).normal[0]!.items;
const WAITING = TRANSFERS.find((t) => t["state"] === "waiting")!;
const TEAM = WAITING["to_team_id"] as string;
const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

describe("プロジェクトの一覧（R27）の移管の受け入れ", () => {
  const FRAME: FrameState = {
    projectNames: new Map([["prj_1", "acme-web"]]),
    projectTeams: new Map([["prj_1", TEAM]]),
    teams: [{ team_id: TEAM, name: "acme", my_role: "owner" }],
    role: () => "unknown",
  };
  function screen(given: ScreenIo) {
    const { client, calls } = clientOf({ "project_transfers.list": () => list(TRANSFERS), "project_transfers.accept": () => ({ ok: true, item: {} }) });
    const { host } = render(<ProjectsScreen client={client as unknown as RouteClient<"R27">} io={given} role="unknown" frame={FRAME} self={null} params={{}} />);
    return { host, accepted: () => calls.filter((c) => c.name === "project_transfers.accept").map((c) => c.item) };
  }
  const row = (host: HTMLElement) => host.querySelector<HTMLElement>(`[data-transfer="${String(WAITING["transfer_id"])}"]`)!;
  const dialog = (host: HTMLElement) => host.querySelector<HTMLElement>('[role="dialog"]')!;

  it("止め終えたものだけ受け入れられ、確認の後に移行・受け入れ先・版を送る", async () => {
    const { host, accepted } = screen(io);
    await settle();
    const rows = [...host.querySelectorAll<HTMLElement>("[data-transfer]")];
    expect(rows).toHaveLength(TRANSFERS.length);
    expect(rows.filter((r) => buttonNamed(r, "受け入れる") !== undefined)).toEqual([row(host)]);
    click(buttonNamed(row(host), "受け入れる"));
    expect(dialog(host).textContent).toContain(WAITING["project_name"] as string);
    click(buttonNamed(dialog(host), "受け入れる"));
    await settle();
    expect(accepted()).toEqual([{ transfer_id: WAITING["transfer_id"], team_id: TEAM, version: WAITING["version"] }]);
  });

  it("表示したまま接続が切れたら、受け入れるを確定待ちに置き、送らずにバッジを出す", async () => {
    let online = true;
    const pending = new Map<string, unknown>();
    const listeners = new Set<() => void>();
    const press = vi.fn(async (draft: { targetId: string }) => {
      pending.set(draft.targetId, { answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" });
      for (const listener of listeners) listener();
      return "tag-1";
    });
    const device = { ...io.device, press, pendingOf: async (id: string) => pending.get(id) ?? null, watch: (listener: () => void) => (listeners.add(listener), () => void listeners.delete(listener)) };
    const { host, accepted } = screen({ ...io, online: () => online, device } as unknown as ScreenIo);
    await settle();
    online = false;
    click(buttonNamed(row(host), "受け入れる"));
    click(buttonNamed(dialog(host), "受け入れる"));
    await settle();
    expect(row(host).textContent).toContain("オンラインになってから確定");
    expect(press).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "project_transfers.accept", targetId: WAITING["transfer_id"], check: { version: WAITING["version"] }, transfer: { teamId: TEAM, transferId: WAITING["transfer_id"] } }),
    );
    expect(accepted()).toEqual([]);
  });
});

describe("プロジェクトの一覧（R27）で、オーナーのチームが無い人", () => {
  it("0 件なら、作成の欄もリンクも出さず、作成できるのはオーナーだと書き、受け入れ待ちの移管を読まない", async () => {
    const frame: FrameState = { projectNames: new Map(), projectTeams: new Map(), teams: [{ team_id: TEAM, name: "acme", my_role: "member" }], role: () => "member" };
    const { client, calls } = clientOf({});
    const { host } = render(<ProjectsScreen client={client as unknown as RouteClient<"R27">} io={io} role="member" frame={frame} self={null} params={{}} />);
    await settle();
    expect(host.querySelector('[data-part="owner-creates"]')?.textContent).toBe("プロジェクトを作成できるのは、チームのオーナーだけです");
    expect(host.querySelector(`[data-opens="new-${TEAM}"], .nd-pane-actions`)).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("「プロジェクト」の行き先（#2323）", () => {
  const OWN = { team_id: TEAM, name: "acme", my_role: "owner" };
  const LAB = { team_id: "team_lab", name: "acme-lab", my_role: "member" };
  const HOME = { team_id: "team_home", name: "acme-home", my_role: "owner", solo: true as const };
  const project = (project_id: string, team_id: string) => ({ project_id, team_id });
  const ONE = [project("prj_1", TEAM)];

  it("1 件だけかを、席のあるチームのものだけで数え、ndf-home は数えない", () => {
    expect(onlyProject([OWN, LAB, HOME], [...ONE, project("prj_home", "team_home")])).toBe("prj_1");
    expect(onlyProject([OWN], [...ONE, project("prj_2", "team_lab")])).toBe("prj_1");
    expect(onlyProject([OWN, LAB], [...ONE, project("prj_2", "team_lab")])).toBeNull();
    expect(onlyProject([OWN, HOME], [project("prj_home", "team_home")])).toBeNull();
    expect(onlyProject(null, ONE)).toBeNull();
    expect(onlyProject([OWN], null)).toBeNull();
  });

  function entry(teams: FrameState["teams"], projects: { project_id: string; team_id: string }[] | null, answer: () => unknown, online = true) {
    const { client, calls } = clientOf({ "project_transfers.list": answer });
    function Probe() {
      return <output>{useProjectsEntry(client as unknown as RouteClient<"R27">, teams, projects, online)}</output>;
    }
    const { host } = render(<Probe />);
    return { path: () => host.textContent, asked: () => calls.map((c) => c.item["team_id"]) };
  }

  it("1 件だけで受け入れ待ちが無いと分かったら、その設定を開く。分かるまでは一覧を開き、オーナーのチーム（ndf-home を除く）にだけ聞く", async () => {
    const { path, asked } = entry([OWN, LAB, HOME], ONE, () => list([]));
    expect(path()).toBe("/projects");
    await settle();
    expect(path()).toBe("/p/prj_1/settings");
    expect(asked()).toEqual([TEAM]);
  });

  it("受け入れ待ちがあるか、読めなければ一覧を開く。受け入れ待ちが無くなったら読み直す", async () => {
    let waiting = TRANSFERS;
    const { path } = entry([OWN], ONE, () => list(waiting));
    await settle();
    expect(path()).toBe("/projects");
    waiting = [];
    act(() => announceWritten("project_transfers.accept"));
    await settle();
    expect(path()).toBe("/p/prj_1/settings");
    const unread = entry([OWN], ONE, () => ({ ok: false, status: 503, reason: "unavailable" }));
    await settle();
    expect(unread.path()).toBe("/projects");
  });

  it("1 件でなければ一覧を開き、受け入れ待ちを読まない。メンバーだけの人は聞かずにその設定を開く", async () => {
    for (const projects of [[], [...ONE, project("prj_2", TEAM)], null]) {
      const { path, asked } = entry([OWN], projects, () => list([]));
      await settle();
      expect([path(), asked()]).toEqual(["/projects", []]);
    }
    const member = entry([LAB], [project("prj_2", "team_lab")], () => list([]));
    await settle();
    expect([member.path(), member.asked()]).toEqual(["/p/prj_2/settings", []]);
  });
});
