import githubDoc from "@nd-factory/contracts/generated/dummy/github_installations.list.json";
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json";
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FrameState, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { onStaleReads } from "../src/screens/shared/stale-reads.ts";
import { consultationOf, materialChoices, newThemeFolder } from "../src/screens/work/consult.tsx";
import { MyWork } from "../src/screens/work/my-work.tsx";
import { ThemeScreen } from "../src/screens/work/theme.tsx";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// ndf-home のリポジトリの登録とテーマ（docs/nd-factory/detail/work-repository.md）。読み出しの値は生成した見本

type Row = Record<string, unknown>;
type Doc = { normal: Row[]; edge: Row[] };
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });

// 端末のデータの口の作り物。写しは持たず、書き込みの記録だけを受ける
const DEVICE = {
  takeRejection: () => null,
  begin: async () => ({ fetchSeq: 1, generation: 0, owner: SESSION }),
  apply: async (_t: unknown, _r: unknown, _p: unknown, show: () => void) => (show(), "shown"),
  deny: async () => "held",
  readSnapshot: async () => ({ kind: "none" }),
  pendingOf: async () => null,
  watch: () => () => {},
  records: { claim: async () => ({ kind: "created" }), update: async () => {}, remove: async () => {} },
  subscribe: () => () => {},
};

const io = {
  online: () => true,
  readTime: async () => null,
  device: DEVICE,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

const frameOf = (solo: boolean): FrameState => ({
  projectNames: new Map(),
  projectTeams: new Map(),
  teams: [{ team_id: TEAM, name: "acme", my_role: "owner", ...(solo ? { solo } : {}) }],
  role: () => "owner",
});

function clientOf(handlers: Record<string, (item: Row) => unknown>) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [handlers[name]!(items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  };
  return { client, calls };
}

const settle = async () => {
  for (let i = 0; i < 10; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
};

const installation = (over: Row) => ({ ...((githubDoc as unknown as { normal: { items: Row[] }[] }).normal[0]!.items[0] as Row), state: "active", repositories: ["acme/notes", "acme/web"], private_repositories: ["acme/notes"], readers: null, ...over });

async function openWork(handlers: Record<string, (item: Row) => unknown>, frame: FrameState, projectId: string | null = null, reload = () => {}) {
  const { client, calls } = clientOf(handlers);
  const { host } = render(<MyWork client={client as unknown as RouteClient<"R14">} io={io} frame={frame} projectId={projectId} reload={reload} />, {}, "/me?item=work");
  await settle();
  return { host, calls };
}

async function openTheme(item: Row) {
  const { client } = clientOf({ "themes.get": () => ({ ok: true, item }) });
  const { host } = render(
    <ThemeScreen client={client as unknown as RouteClient<"R24">} io={io} role="unknown" frame={frameOf(true)} self={null} params={{ projectId: PROJECT, themeId: String(item["theme_id"]) }} />,
  );
  await settle();
  return host;
}

beforeEach(() => installLocks());
afterEach(unmountAll);

describe("ndf-home のリポジトリの登録", () => {
  it("1 人だけのチームが無ければ、ほかのチームがあっても、まずそれを作り、枠の一覧を読み直させる", async () => {
    const reloadPlaces = vi.fn();
    const stop = onStaleReads(["teams.list", "projects.list"], reloadPlaces);
    const { host, calls } = await openWork({ "teams.create": () => ({ ok: true, item: { team_id: TEAM } }) }, frameOf(false));
    expect(calls).toEqual([]);
    click(buttonNamed(host, "登録を始める"));
    await settle();
    expect(calls[0]).toMatchObject({ name: "teams.create", item: { name: "ndf-home", solo: true } });
    expect(reloadPlaces).toHaveBeenCalled();
    stop();
  });

  it("private でないリポジトリは選べず理由を出し、private なら読める人の数を見せてから登録する", async () => {
    const reload = vi.fn();
    const { host, calls } = await openWork(
      {
        "github_installations.list": (item) => list([installation(item["readers_of"] === undefined ? {} : { readers: 3 })]),
        "work_repositories.create": () => ({ ok: true, item: { project_id: PROJECT, team_id: TEAM } }),
      },
      frameOf(true),
      null,
      reload,
    );
    const open = host.querySelector<HTMLInputElement>('input[value="acme/web"]')!;
    expect(open.disabled).toBe(true);
    expect(open.closest("label")?.textContent).toContain("非公開（private）でないため、登録できません");
    expect(buttonNamed(host, "登録する")).toBeUndefined();
    click(host.querySelector('input[value="acme/notes"]'));
    await settle();
    expect(host.querySelector('[data-part="readers"]')?.textContent).toContain("3 人");
    click(buttonNamed(host, "登録する"));
    await settle();
    expect(calls.at(-1)).toMatchObject({ name: "work_repositories.create", item: { team_id: TEAM, github_repo: "acme/notes" } });
    expect(reload).toHaveBeenCalled();
  });

  it("選んだ後に公開へ変わっていれば、断られた理由を出す", async () => {
    const { host } = await openWork(
      { "github_installations.list": () => list([installation({ readers: 1 })]), "work_repositories.create": () => ({ ok: false, status: 409, reason: "repository_not_private" }) },
      frameOf(true),
    );
    click(host.querySelector('input[value="acme/notes"]'));
    await settle();
    expect(host.querySelector('[data-part="readers"]')?.textContent).toContain("あなただけです");
    click(buttonNamed(host, "登録する"));
    await settle();
    expect(host.textContent).toContain("GitHub で非公開（private）と確認できないリポジトリは使えません");
  });
});

describe("テーマの一覧", () => {
  const open = (reply: Row) => openWork({ "themes.list": () => reply }, frameOf(true), PROJECT);

  it("テーマと、まだテーマにしていないフォルダを並べる", async () => {
    const { host } = await open((themesListDoc as unknown as Doc).normal[0]!);
    expect([...host.querySelectorAll("[data-theme]")].map((e) => e.getAttribute("data-theme"))).toEqual(["support/theme.md", "onboarding/theme.md"]);
    expect(host.querySelector("[data-theme] a")?.getAttribute("href")).toMatch(new RegExp(`^/p/${PROJECT}/themes/thm_`));
    expect(host.querySelector("[data-folder] a")?.getAttribute("href")).toBe(`/p/${PROJECT}/docs?path=memo%2FREADME.md`);
    expect(host.querySelector('[data-part="exposed"]')).toBeNull();
  });

  it("private でなくなったら警告し、ID の無いテーマと出していない数を伝える", async () => {
    const { host } = await open((themesListDoc as unknown as Doc).edge[0]!);
    expect(host.querySelector('[data-part="exposed"]')?.textContent).toContain("acme/notes");
    expect(host.querySelector("[data-theme]")?.textContent).toContain("正しい ID が無い");
    expect(host.querySelector("[data-theme] a")?.getAttribute("href")).toContain("/docs?path=support%2Ftheme.md");
    expect(host.textContent).toContain("ほかに 3 件あります");
    expect(host.textContent).toContain("一部だけを受け取りました");
  });
});

describe("テーマ", () => {
  it("決まった順に節を並べ、欠けた節は「まだありません」と出し、文書を文書ビューアで開く", async () => {
    const host = await openTheme((themesGetDoc as unknown as { normal: { item: Row }[] }).normal[0]!.item);
    expect([...host.querySelectorAll("[data-section]")].map((s) => s.getAttribute("data-section"))).toEqual(["aim", "decisions", "undecided", "next", "handed", "documents"]);
    expect(host.querySelector('[data-section="handed"]')?.textContent).toBe("渡したものまだありません");
    expect(host.querySelector('[data-section="decisions"]')?.textContent).toContain("理由: 誤った返事を出したときの影響が大きい");
    expect(host.querySelector('[data-section="documents"] a')?.getAttribute("href")).toBe(`/p/${PROJECT}/docs?path=support%2Fsurvey.md`);
  });

  it("決まった見出しに当たらない節も、落とさずに出す", async () => {
    const host = await openTheme((themesGetDoc as unknown as { edge: { item: Row }[] }).edge[0]!.item);
    expect([...host.querySelectorAll('[data-section="other"] h2')].map((h) => h.textContent)).toEqual(["メモ", "参考"]);
    expect(host.querySelector('[data-part="exposed"]')).not.toBeNull();
  });
});

describe("テーマの相談（#819）", () => {
  const at = new Date(2026, 0, 2, 9).getTime();
  it("新しいテーマのフォルダは themes/<日付>-<短い名前> で、空白と区切りはハイフンにし、使える名前が無ければ作らない", () => {
    expect(newThemeFolder(" 請求の 分け方 ", at)).toBe("themes/2026-01-02-請求の-分け方");
    expect(newThemeFolder("a/b\\c", at)).toBe("themes/2026-01-02-a-b-c");
    expect(newThemeFolder("../..", at)).toBeNull();
    expect(newThemeFolder("   ", at)).toBeNull();
  });
  it("「材料を足す」で選べるのは、一覧に出る（今の自分に見える）プロジェクトのうち、ndf-home のリポジトリのほかだけ（#820）", () => {
    expect(materialChoices([{ project_id: PROJECT, name: "ndf-home" }, { project_id: "prj_web", name: "acme-web" }, { project_id: "prj_api" }], PROJECT)).toEqual([
      { project_id: "prj_web", name: "acme-web" },
      { project_id: "prj_api", name: "prj_api" },
    ]);
  });

  it("テーマの相談は、同じプロジェクトの同じテーマの相談のコンテナだけ", () => {
    const row = (project_id: string, theme_id: string | null) => ({ project_id, consultation: theme_id === null ? null : { theme_id, web: false, push: null } }) as never;
    const THEME = "thm_01935b4e-7c2a-7d10-8f3e-00000000c001";
    expect(consultationOf([row(PROJECT, null), row("prj_other", THEME)], PROJECT, THEME)).toBeNull();
    expect(consultationOf([row(PROJECT, THEME)], PROJECT, THEME)).toMatchObject({ project_id: PROJECT });
  });
});
