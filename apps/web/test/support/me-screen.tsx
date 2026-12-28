import delegationsListDoc from "@nd-factory/contracts/generated/dummy/delegations.list.json";
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json";
import type { GuideMode } from "@nd-factory/contracts/values";
import { vi } from "vitest";
import type { ScreenDevice } from "../../src/app/device-view.ts";
import { FeatureFlagsContext, type FeatureFlagValues } from "../../src/app/feature-flags.ts";
import type { FrameState, RouteClient, ScreenIo } from "../../src/app/operations.ts";
import { createI18n } from "../../src/i18n/context.ts";
import type { ApiReply } from "../../src/offline/api-transport.ts";
import { type LinkFlow, type LinkLogin, type MeProps, MeScreen, type SelfSource, type UnlinkCurrent } from "../../src/screens/me.tsx";
import { NOW, render } from "./render.tsx";

// R14 アカウントの設定のテストが分け合う、見本の値・作り物の口・描く関数

export type Row = Record<string, unknown>;
export type Self = Row & { user_id: string; logins: Row[] };
export const NORMAL = (usersGetDoc as { normal: { item: Self }[] }).normal[0]!.item;
export const EDGE = (usersGetDoc as { edge: { item: Self }[] }).edge[0]!.item;
export const DELEGATIONS = (delegationsListDoc as { normal: { items: Row[] }[] }).normal[0]!.items;
export const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";

export const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
export const reply = (results: unknown): ApiReply => ({
  kind: "response",
  status: 200,
  result: { ok: true, results: results as never },
  retryAfter: null,
  date: null,
  owner: SESSION,
});

// 端末のデータの口の作り物。読んだ値をそのまま出し、写しは利用者の行（self）だけを持つ
export const deviceOf = (snapshot: Self | null = null) => ({
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async (kind: string) =>
    kind === "self" && snapshot !== null ? { kind: "value", value: snapshot, receivedAt: NOW, generation: 0 } : { kind: "none" },
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
}) as unknown as ScreenDevice;
export const ioOf = (o: { online?: boolean; device?: ScreenDevice | null; snapshot?: Self; readTime?: ScreenIo["readTime"]; isCurrent?: ScreenIo["auth"]["isCurrent"] } = {}): ScreenIo => ({
  online: () => o.online ?? true,
  readTime: o.readTime ?? (async () => null),
  // つながっていないときは、組の準備で置いた利用者の写しを読む
  device: o.device === undefined ? deviceOf(o.online === false ? (o.snapshot ?? NORMAL) : null) : o.device,
  auth: { current: () => SESSION, isCurrent: o.isCurrent ?? (async () => true), refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
});

export const FRAME: FrameState = {
  projectNames: new Map([[PROJECT, "acme-web"]]),
  projectTeams: new Map([[PROJECT, "team_01935b4e-7c2a-7d10-8f3e-00000000a001"]]),
  teams: null,
  role: () => "unknown",
};

type Handler = (name: string, item: Row) => unknown;

export function clientOf(handler: Handler) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return reply([handler(name, items[0]!)]);
    },
  };
  return { client, calls };
}

export const list = (items: Row[]) => ({ ok: true, items, next_cursor: null });
export const handlerOf =
  (self: Self = NORMAL, over: Partial<Record<string, (item: Row) => unknown>> = {}): Handler =>
  (name, item) => {
    const own = over[name];
    if (own !== undefined) return own(item);
    switch (name) {
      case "users.get":
        return { ok: true, item: self };
      case "delegations.list":
        return list(DELEGATIONS);
      case "notification_targets.list":
      case "machines.list":
      case "local_sessions.list":
      case "machine_downloads.list":
        return list([]);
      case "delegations.create":
        return { ok: true, item: { delegation_id: "dlg_01935b4e-7c2a-7d10-8f3e-00000000f010", token: "example-delegation-token-1" } };
      default:
        return { ok: true, item: {} };
    }
  };

export type Options = {
  handler?: Handler;
  source?: SelfSource;
  linkLogin?: LinkLogin;
  unlinkCurrent?: UnlinkCurrent;
  online?: boolean;
  device?: ScreenDevice | null;
  snapshot?: Self;
  idps?: MeProps["idps"];
  webPushPublicKey?: string;
  onSettings?: MeProps["onSettings"];
  flags?: FeatureFlagValues;
  ownStorage?: boolean;
  readTime?: ScreenIo["readTime"];
  isCurrent?: ScreenIo["auth"]["isCurrent"];
  locale?: "ja" | "en";
  /** トグルと合わせた進め方。省けば通常モード */
  guideMode?: GuideMode;
  teams?: FrameState["teams"];
  onDeleted?: () => void;
};

export function meScreen(o: Options = {}) {
  const { client, calls } = clientOf(o.handler ?? handlerOf());
  const view = render(
    <FeatureFlagsContext value={o.flags ?? new Map()}>
    <MeScreen
      client={client as RouteClient<"R14">}
      io={ioOf({ online: o.online, device: o.device, snapshot: o.snapshot, readTime: o.readTime, isCurrent: o.isCurrent })}
      role="unknown"
      frame={o.teams === undefined ? FRAME : { ...FRAME, teams: o.teams }}
      self={o.source ?? { kind: "read" }}
      params={{}}
      linkLogin={o.linkLogin}
      unlinkCurrent={o.unlinkCurrent}
      idps={o.idps ?? ["google", "github"]}
      webPushPublicKey={o.webPushPublicKey}
      onSettings={o.onSettings}
      ownStorage={o.ownStorage}
      {...(o.onDeleted === undefined ? {} : { onDeleted: o.onDeleted })}
    />
    </FeatureFlagsContext>,
    createI18n(o.locale ?? "ja", "UTC", () => NOW, o.guideMode),
  );
  return { ...view, calls };
}

export const loginRow = (host: HTMLElement, idp: string) => host.querySelector<HTMLElement>(`[data-login="${idp}"]`);
export const dialog = () => document.querySelector<HTMLElement>("dialog");
export const dialogButton = (name: string) => [...(dialog()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === name);

export function linkOf(flow: LinkFlow | null): LinkLogin & { [K in keyof LinkLogin]: ReturnType<typeof vi.fn> } {
  return {
    start: vi.fn(async () => "redirected" as const),
    resume: vi.fn(async () => flow),
    confirm: vi.fn(async (id: string): Promise<LinkFlow> => ({ id, stage: "linked" })),
    cancel: vi.fn(async () => {}),
  };
}
