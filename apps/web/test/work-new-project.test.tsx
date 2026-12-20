import { handoverDigest } from "@nd-factory/core/handover-check";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { NewProjectPanel } from "../src/screens/work/new-project.tsx";
import { click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// テーマの画面の「新しいプロジェクトにする」（#822。docs/nd-factory/detail/work-repository.md の「新しいプロジェクトにする」）。値はどれも作り物

type Row = Record<string, unknown>;
const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a020";
const EXISTING = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const CREATED = "prj_01935b4e-7c2a-7d10-8f3e-00000000a013";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const SOLO = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const MEMBER_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a003";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000a031";
const SESSION_ID = "ses_01935b4e-7c2a-7d10-8f3e-00000000a041";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };

const DEVICE = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: {
    claim: async () => ({ kind: "created" }),
    update: async () => {},
    remove: async () => {},
  },
  subscribe: () => () => {},
};
const io = {
  online: () => true,
  readTime: async () => null,
  device: DEVICE,
  auth: {
    current: () => SESSION,
    isCurrent: async () => true,
    refresh: async () => false,
    signin: async () => {},
    sessionEnded: async () => {},
  },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

const TEAMS: FrameState["teams"] = [
  { team_id: TEAM, name: "acme", my_role: "owner" },
  { team_id: SOLO, name: "ndf-home", my_role: "owner", solo: true },
  { team_id: MEMBER_TEAM, name: "acme-lab", my_role: "member" },
];

const FEED: SessionFeed = {
  ...NO_FEED,
  kind: "ready",
  teams: [{ team_id: TEAM, name: "acme" }],
  projects: [
    { project_id: EXISTING, team_id: TEAM, name: "acme-web" },
    { project_id: WORK, team_id: SOLO, name: "ndf-home" },
  ],
  repositories: [
    { project_id: EXISTING, github_repo: "acme/web", primary: true },
    { project_id: WORK, github_repo: "acme/notes", primary: true },
  ],
};

const INSTALLATION = {
  installation_id: 1,
  team_id: TEAM,
  account: "acme",
  state: "active",
  repositories: ["acme/web", "acme/notes", "acme/shop", "acme/blog"],
  private_repositories: ["acme/shop"],
  readers: null,
};

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};

function choose(select: HTMLSelectElement, value: string): void {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

const ok = (item: Row) => ({ ok: true, item });

/** hands は consultations.hand の答えを順に返す。尽きたら受ける */
async function open(hands: Row[] = []) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      const result =
        name === "github_installations.list"
          ? { ok: true, items: [INSTALLATION], next_cursor: null }
          : name === "projects.create"
            ? ok({ project_id: CREATED, team_id: TEAM })
            : name === "repositories.get"
              ? ok({
                  project_id: CREATED,
                  repository: items[0]!["repository"],
                  private: true,
                })
              : (hands.shift() ?? ok({ session_id: SESSION_ID, state: "running" }));
      return {
        kind: "response",
        status: 200,
        result: { ok: true, results: [result] },
        retryAfter: null,
        date: null,
        owner: SESSION,
      };
    },
  };
  const { host } = render(
    <SessionFeedContext value={FEED}>
      <NewProjectPanel client={client as unknown as RouteClient<"R24">} io={io} machineId={MACHINE} sessionId={SESSION_ID} teams={TEAMS} workRepository="acme/notes" paths={["support/theme.md", "support", "support/survey.md"]} handover={null} />
    </SessionFeedContext>,
  );
  const selects = () => [...host.querySelectorAll<HTMLSelectElement>("select")];
  const fill = async ({ name = "acme-shop", repository = "acme/shop", title = "お店の受付を作る", body = "予約の受付を Web で受ける。\n" } = {}) => {
    typeInto(host.querySelector<HTMLInputElement>('[data-part="new-project"] > .nd-field input'), name);
    choose(selects()[0]!, TEAM);
    await settle();
    choose(selects()[1]!, repository);
    typeInto(host.querySelector('[data-part="hand-issue"] input'), title);
    typeInto(host.querySelector('[data-part="hand-issue"] textarea'), body);
  };
  const mark = () => click(host.querySelector('[data-part="hand-read"]'));
  const button = () => host.querySelector<HTMLButtonElement>(".nd-consult-acts button")!;
  const named = (op: string) => calls.filter((c) => c.name === op);
  return { host, calls, selects, fill, mark, button, named };
}

beforeEach(() => installLocks());
afterEach(unmountAll);

describe("新しいプロジェクトにする（#822）", () => {
  it("チームは持ち主のものだけで、1 人だけのチームを出さない。リポジトリに ndf-home のリポジトリと、ほかのプロジェクトのメインを出さない", async () => {
    const { selects } = await open();
    expect([...selects()[0]!.options].map((o) => o.value)).toEqual(["", TEAM]);
    choose(selects()[0]!, TEAM);
    await settle();
    expect([...selects()[1]!.options].map((o) => o.value)).toEqual(["", "acme/shop", "acme/blog"]);
  });

  it("読んだ印を付けるまで、プロジェクトも Issue も作らない。印の後に名前か文を変えると印が外れる", async () => {
    const { host, fill, mark, button, named } = await open();
    await fill();
    expect(button().disabled).toBe(true);
    click(button());
    await settle();
    expect(named("projects.create")).toHaveLength(0);
    expect(named("consultations.hand")).toHaveLength(0);
    mark();
    expect(button().disabled).toBe(false);
    typeInto(host.querySelector<HTMLInputElement>('[data-part="new-project"] > .nd-field input'), "acme-shop2");
    expect(host.querySelector<HTMLInputElement>('[data-part="hand-read"]')!.checked).toBe(false);
    mark();
    typeInto(host.querySelector('[data-part="hand-issue"] textarea'), "予約の受付を Web で受ける。。");
    expect(button().disabled).toBe(true);
  });

  it("押すと、プロジェクトを作り、そのメインのリポジトリへ、既存のプロジェクトへ伝えるときと同じ要約値で最初の Issue を 1 件渡す", async () => {
    const { fill, mark, button, named } = await open();
    await fill();
    mark();
    click(button());
    await settle();
    expect(named("projects.create").map((c) => c.item)).toEqual([
      expect.objectContaining({
        team_id: TEAM,
        name: "acme-shop",
        primary_repository: "acme/shop",
      }),
    ]);
    const texts = {
      issues: [{ title: "お店の受付を作る", body: "予約の受付を Web で受ける。\n" }],
      mvv: null,
    };
    expect(named("consultations.hand").map((c) => c.item)).toEqual([
      expect.objectContaining({
        machine_id: MACHINE,
        session_id: SESSION_ID,
        project_id: CREATED,
        repository: "acme/shop",
        private: true,
        texts,
        read: handoverDigest({ repository: "acme/shop", private: true, texts }),
      }),
    ]);
  });

  it("公開のリポジトリなら「だれでも読めます」と出す", async () => {
    const { host, fill } = await open();
    await fill({ repository: "acme/blog" });
    expect(host.querySelector('[data-part="hand-public"]')?.textContent).toContain("だれでも読めます");
  });

  // 現状固定（#1400 のリファクタリングの前の出力）: 読める人はチームの名前で出し、非公開なら「だれでも読めます」を出さない
  it("読める人をチームの名前で出し、非公開のリポジトリなら「だれでも読めます」を出さない", async () => {
    const { host, fill } = await open();
    await fill();
    expect(host.querySelector('[data-part="hand-readers"]')?.textContent).toContain("チーム「acme」の人");
    expect(host.querySelector('[data-part="hand-public"]')).toBeNull();
  });

  it("Issue の作成を断られてもプロジェクトは残り、Issue だけをやり直す。2 回目はプロジェクトを作らない", async () => {
    const { host, fill, mark, button, named } = await open([{ ok: false, status: 409, reason: "visibility_changed" }]);
    await fill();
    mark();
    click(button());
    await settle();
    expect(named("projects.create")).toHaveLength(1);
    expect(host.querySelector('[data-part="new-project-created"]')?.textContent).toContain("acme-shop");
    expect(button().textContent).toBe("Issue だけを再作成");
    expect(button().disabled).toBe(false);
    click(button());
    await settle();
    expect(named("projects.create")).toHaveLength(1);
    expect(named("consultations.hand").map((c) => c.item["project_id"])).toEqual([CREATED, CREATED]);
  });

  it.each([
    ["Issue の本文の ndf-home のリポジトリの名前", { body: "元は acme/notes にある" }, "work_repository"],
    ["Issue の本文のテーマのパス", { body: "support/survey.md を読む" }, "path"],
    ["プロジェクトの名前の ndf-home のリポジトリの名前", { name: "acme/notes の続き" }, "work_repository"],
    ["秘密の形の文字", { body: `${"ghp_"}${"x".repeat(36)}` }, "secret"],
  ])("%sがあると、消すまで作らない", async (_what, values, kind) => {
    const { host, fill, mark, button, named } = await open();
    await fill(values);
    mark();
    expect(host.querySelector(`[data-part="hand-blocked"] [data-finding="${kind}"]`)).not.toBeNull();
    expect(button().disabled).toBe(true);
    click(button());
    await settle();
    expect(named("projects.create")).toHaveLength(0);
  });

  it("呼ぶのは、今ある導入の一覧・プロジェクトの作成・公開の範囲・渡す操作だけで、新しい出口を使わない", async () => {
    const { calls, fill, mark, button } = await open();
    await fill();
    mark();
    click(button());
    await settle();
    expect(new Set(calls.map((c) => c.name))).toEqual(new Set(["github_installations.list", "projects.create", "consultations.hand", "repositories.get"]));
  });
});
