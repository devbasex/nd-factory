import installationsDoc from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import projectDoc from "@nd-factory/contracts/generated/dummy/projects.get.json";
import repositoriesDoc from "@nd-factory/contracts/generated/dummy/repositories.list.json";
import { act } from "react";
import { type InitialEntry, useLocation } from "react-router";
import { expect, vi } from "vitest";
import type { ScreenDevice } from "../../src/app/device-view.ts";
import { FeatureFlagsContext } from "../../src/app/feature-flags.ts";
import type { FrameState, Role, RouteClient, ScreenIo } from "../../src/app/operations.ts";
import type { ApiReply } from "../../src/offline/api-transport.ts";
import { projectsPath } from "../../src/routes/route-table.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../../src/screens/local/session-feed.ts";
import { ProjectSettingsScreen } from "../../src/screens/project-settings.tsx";
import { click, NOW, render, until } from "./render.tsx";

export { until };

// プロジェクトの設定（R28）と作る欄（R27）のテストの共通の準備。読み出しの値は生成した見本

export type Row = Record<string, unknown>;
export const PROJECT = (projectDoc as { normal: { item: Row }[] }).normal[0]!.item;
export const PROJECT_ID = PROJECT["project_id"] as string;
export const TEAM_A = PROJECT["team_id"] as string;
export const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
export const REPOSITORIES = (repositoriesDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
export const INSTALLATIONS = (installationsDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
export const CREATED = "prj_01935b4e-7c2a-7d10-8f3e-00000000a301";

export const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
export const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

type Pending = { answerTag: string; deadline: string };

// 端末のデータを使える口。press は確定待ちに置き、pendingOf はその対象の件を返す
export function deviceOf() {
  const pending = new Map<string, Pending>();
  const listeners = new Set<() => void>();
  const press = vi.fn(async (draft: { targetId: string }) => {
    pending.set(draft.targetId, { answerTag: `tag-${pending.size + 1}`, deadline: "2026-01-03T00:00:00.000Z" });
    for (const l of listeners) l();
    return `tag-${pending.size}`;
  });
  const device = {
    takeRejection: () => null,
    begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
    apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
    readSnapshot: async () => ({ kind: "none" }),
    press,
    withdraw: async () => "removed",
    pendingOf: async (targetId: string) => pending.get(targetId) ?? null,
    watch: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
    subscribe: () => () => {},
  } as unknown as ScreenDevice;
  return { device, press };
}

// つながりは途中で切れることがあるので、io.online() は毎回この値を読む
export const net = { online: true };
export const ioOf = (screenDevice: ScreenDevice | null): ScreenIo => ({
  online: () => net.online,
  readTime: async () => null,
  device: screenDevice,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

export const frameOf = (role: Role): FrameState => ({
  projectNames: new Map([[PROJECT_ID, "acme-web"]]),
  projectTeams: new Map([[PROJECT_ID, TEAM_A]]),
  teams: [
    { team_id: TEAM_A, name: "acme", my_role: "owner" },
    { team_id: TEAM_B, name: "acme-lab", my_role: "member" },
  ],
  // R8 は projects.get の結果の割り当て先で役割を決める
  role: (project) => (project === null ? "unknown" : role),
});

export type Handler = (name: string, item: Row) => unknown;
export const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });

export const handlerOf =
  (over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "projects.get":
        return { ok: true, item: PROJECT };
      case "repositories.list":
        return list(REPOSITORIES);
      case "github_installations.list":
        return list(INSTALLATIONS);
      case "projects.list":
      case "session_containers.list":
        return list([]);
      case "sub_patrols.get":
        return { ok: true, item: { project_id: PROJECT_ID, unavailable: null, repositories: [] } };
      case "projects.create":
        return { ok: true, item: { project_id: CREATED, team_id: TEAM_A } };
      default:
        return { ok: true, item: {} };
    }
  };

export function Where() {
  const location = useLocation();
  return <output data-path={location.pathname + location.search} data-created={String((location.state as { created?: unknown } | null)?.created === true)} />;
}

/** 応答が届かなかったことにする、Handler の戻り値 */
export const LOST = Symbol("lost");

export function clientOf(handler: Handler) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      // 応答を待たせる見本（Promise を返す）も受ける
      const result = await handler(name, items[0]!);
      return result === LOST ? ({ kind: "network", owner: SESSION } as ApiReply) : reply([result]);
    },
  };
  return { client, calls };
}

export function settingsScreen(handler: Handler, options: { role?: Role; device?: ScreenDevice | null; at?: InitialEntry; flags?: ReadonlyMap<string, boolean>; feed?: Partial<SessionFeed> } = {}) {
  const { client, calls } = clientOf(handler);
  const io = ioOf(options.device ?? null);
  const view = render(
    <FeatureFlagsContext value={options.flags ?? new Map()}>
      <SessionFeedContext value={{ ...NO_FEED, ...options.feed }}>
        <ProjectSettingsScreen
          client={client as RouteClient<"R28">}
          io={io}
          role="unknown"
          frame={frameOf(options.role ?? "owner")}
          self={null}
          params={{ projectId: PROJECT_ID }}
          list={projectsPath(TEAM_A)}
        />
      </SessionFeedContext>
      <Where />
    </FeatureFlagsContext>,
    {},
    options.at,
  );
  const named = (name: string) => calls.filter((c) => c.name === name);
  return { ...view, calls, named };
}

export const rowsReady = (host: HTMLElement) => until(() => expect(host.querySelector('[data-state="rows"]')).not.toBeNull());
export const choose = (select: HTMLSelectElement | null | undefined, value: string) => {
  if (!select) throw new Error("選ぶ欄が無い");
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
export const dialogButton = (host: HTMLElement, name: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === name);
export const section = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-section="${name}"]`)!;

/** 項目の行のボタンを押す */
export const pressQuick = (host: HTMLElement, item: string) => click(host.querySelector(`[data-item="${item}"] [data-part="quick"] button`));

/** テストごとに、ブラウザーの置き場とつながりを始めの形に戻す */
export function resetBrowser(): void {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
  net.online = true;
}
