// @vitest-environment jsdom
import type { Capacity } from "@nd-factory/contracts/capacity";
import { createOperationClient } from "@nd-factory/contracts/client";
import { ITEM_REASONS, REQUEST_REASONS } from "@nd-factory/contracts/reasons";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { reasonKey } from "../src/i18n/translate.ts";
import { projectSettingsPath } from "../src/routes/route-table.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { refusalNextOf, refusalTargetOf } from "../src/screens/shared/refusal-next.ts";
import { useSettingsAction } from "../src/screens/shared/settings-action.ts";
import { ActionNotes } from "../src/screens/shared/settings-parts.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// できるようになれば通る操作を断られたときに、押した所に出す理由と次の一手（#3565）

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000e210";
const REPO = "repo_01935b4e-7c2a-7d10-8f3e-00000000e211";
const IDS = { project_id: PROJECT, repo_id: REPO };
const UPDATE = "work_repositories.update";
const t = createI18n("ja", "UTC", () => NOW).t;

const WAITS = ["too_many_requests", "github_rate_limited", "queue_adds_full", "organizer_limit"];

/** 欄に書いて押すページ。操作の共通の送り方だけを使う */
function Form({ client, online }: { client: RouteClient<"R14">; online: () => boolean }) {
  const [text, setText] = useState("");
  const action = useSettingsAction(client, { ...io, online }, { returnTo: "/me", failed: "screens.me.failed" });
  return (
    <>
      <input value={text} onChange={(event) => setText(event.target.value)} />
      <button onClick={() => action.run(UPDATE, { github_repo: text }, { ids: IDS }, "result.confirmed")}>送る</button>
      <ActionNotes action={action} online />
    </>
  );
}

function show({ role = "owner", guideMode = "standard" }: { role?: string; guideMode?: "standard" | "beginner" } = {}) {
  const world = { online: true, reason: null as string | null, status: 409, capacity: undefined as Capacity | undefined, http: null as { status: number; body: unknown } | null };
  const { client, calls } = clientOf({ [UPDATE]: () => (world.reason === null ? { ok: true, item: { project_id: PROJECT, new_repo_id: REPO } } : { ok: false, status: world.status, reason: world.reason, ...(world.capacity === undefined ? {} : { capacity: world.capacity }) }) });
  // http があれば、要求全体への応答の本文を、本物の呼び出しの口で読む
  const { call } = client;
  client.call = async (name, items) => {
    const reply = await call(name, items);
    const { http } = world;
    if (http === null) return reply;
    const result = await createOperationClient(async () => http).call(UPDATE, items as never);
    return { ...reply, status: http.status, result: result as never };
  };
  const feed = { ...NO_FEED, teams: [{ team_id: "team_a", my_role: role }], projects: [{ project_id: PROJECT, team_id: "team_a" }] } as unknown as typeof NO_FEED;
  const { host } = render(
    <SessionFeedContext value={feed}>
      <Form client={client as unknown as RouteClient<"R14">} online={() => world.online} />
    </SessionFeedContext>,
    { guideMode } as Parameters<typeof render>[1],
  );
  const press = async (name: string) => {
    click(buttonNamed(host, name));
    await settle();
  };
  return {
    world,
    host,
    press,
    refuse: async (reason: string, text = "acme/notes") => {
      world.reason = reason;
      typeInto(host.querySelector("input"), text);
      await press("送る");
    },
    sent: () => calls.map(({ item }) => item["github_repo"]),
    next: () => host.querySelector('[data-part="refusal-next"]'),
    link: () => host.querySelector<HTMLAnchorElement>('[data-part="refusal-next"] a'),
  };
}

beforeEach(() => {
  // jsdom には無い、送る前に取る排他ロック
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
afterEach(unmountAll);

describe("理由のコードごとの次の一手", () => {
  it.each([
    ["runtime_outdated", "update", `/me/machines?machine=${MACHINE}&item=environment`],
    ["images_unsupported", "update", `/me/machines?machine=${MACHINE}&item=environment`],
    ["machine_offline", "connect", `/me/machines?machine=${MACHINE}&item=environment`],
    ["machine_stopped", "connect", `/me/machines?machine=${MACHINE}&item=environment`],
    ["containers_unavailable", "connect", `/me/machines?machine=${MACHINE}&item=environment`],
    ["ndf_setting_not_read", "connect", `/me/machines?machine=${MACHINE}&item=environment`],
    ["session_not_running", "session", "/sessions"],
    ["local_browser_not_registered", "browser", "/me?item=browsers"],
    ["sub_patrols_unsupported", "session", "/sessions"],
    ["documents_unreadable", "app", "https://github.com/acme/notes/settings/installations"],
    ["github_not_linked", "link", "/me?item=logins"],
    ["repository_not_private", "visibility", "https://github.com/acme/notes/settings"],
    ["repo_not_private", "visibility", "https://github.com/acme/notes/settings"],
  ])("%s は %s へ進み、理由の文がある", (reason, kind, href) => {
    expect(refusalNextOf(reason, { machineId: MACHINE, projectId: PROJECT, repository: "acme/notes" })).toMatchObject({ kind, href });
    expect(reasonKey(reason)).toBe(`errors.reason.${reason}`);
  });

  it.each(WAITS)("待てば空く上限の %s は、開く所の無い「待つ」になり、理由の表で ground が wait である", (reason) => {
    expect(refusalNextOf(reason, { projectId: PROJECT })).toEqual({ kind: "wait" });
    const grounds = [...REQUEST_REASONS, ...ITEM_REASONS, ...OPERATIONS.flatMap((op) => op.reasons)].filter((r) => r.code === reason).map((r) => r.ground);
    expect(new Set(grounds)).toEqual(new Set(["wait"]));
  });

  it.each(["repo_not_in_project", "repository_unregistered"])("%s は、プロジェクトが分かればその登録へ、分からなければプロジェクトの一覧へ進む", (reason) => {
    expect(refusalNextOf(reason, { projectId: PROJECT })).toEqual({ kind: "register", projectId: PROJECT });
    expect(refusalNextOf(reason, {})).toMatchObject({ kind: "register", href: "/projects" });
  });

  it("対象が分からなければ、PC は一覧を開き、リポジトリは開く所を出さない", () => {
    expect(refusalNextOf("machine_offline", {})).toMatchObject({ href: "/me/machines" });
    expect(refusalNextOf("repository_not_private", {})).toMatchObject({ href: null });
  });

  it.each(["version_mismatch", "not_found", "unavailable", "toString"])("できるようになっても通らない %s には、次の一手を出さない", (reason) => {
    expect(refusalNextOf(reason, { projectId: PROJECT })).toBeNull();
  });

  it("対象は、先に渡した値から読み、文字列でない値と空の値を使わない", () => {
    expect(refusalTargetOf({ machine_id: MACHINE, project_id: "" }, { project_id: PROJECT, github_repo: "acme/notes" }, { project_id: "prj_other" }, null)).toEqual({ machineId: MACHINE, projectId: PROJECT, repository: "acme/notes" });
    expect(refusalTargetOf({ repository: 3 }, "text")).toEqual({ machineId: undefined, projectId: undefined, repository: undefined });
  });
});

it("1 件ごとにプロジェクトを選ぶ操作では、選んだプロジェクトが 1 つだけのときに対象にする", () => {
  const sent = (...ids: string[][]) => refusalTargetOf({}, { entries: ids.map((project_ids) => ({ project_ids })) }).projectId;
  expect([sent([PROJECT], [PROJECT]), sent([PROJECT], ["prj_other"]), sent([])]).toEqual([PROJECT, undefined, undefined]);
});

describe("操作の共通の送り方で断られたとき", () => {
  it.each([
    ["runtime_outdated", "write.refused.open.update", "/me/machines"],
    ["machine_offline", "write.refused.open.connect", "/me/machines"],
    ["github_not_linked", "write.refused.open.link", "/me?item=logins"],
    ["repo_not_in_project", "screens.approvals.hold.openSettings", `/p/${PROJECT}/settings?item=repositories`],
    ["repository_not_private", "write.refused.open.visibility", "https://github.com/acme/notes/settings"],
  ] as const)("%s は、押した所に理由の文と、新しいタブで開く一手を出す", async (reason, label, href) => {
    const page = show();
    await page.refuse(reason);
    expect(page.host.querySelector('[role="alert"]')?.textContent).toBe(t(reasonKey(reason)));
    const link = page.link()!;
    expect([link.textContent, link.getAttribute("href"), link.target]).toEqual([t(label), href, "_blank"]);
  });

  it("入力を残し、もう一度押すまで送らず、押すと断られたときの内容を送る", async () => {
    const page = show();
    await page.refuse("machine_offline");
    expect(page.host.querySelector("input")?.value).toBe("acme/notes");
    // できるようになっても、押すまでは送らない
    page.world.reason = null;
    await settle();
    expect(page.sent()).toEqual(["acme/notes"]);
    await page.press(t("write.refused.again"));
    expect(page.sent()).toEqual(["acme/notes", "acme/notes"]);
    expect(page.next()).toBeNull();
    expect(page.host.querySelector('[role="status"]')?.textContent).toBe(t("result.confirmed"));
  });

  it.each([
    ["github_rate_limited", 503],
    ["queue_adds_full", 409],
  ])("待てば空く上限の %s に達したら、入力を残して待てばよいことを出し、もう一度押すと同じ内容を送る", async (reason, status) => {
    const page = show();
    page.world.status = status;
    await page.refuse(reason);
    expect(page.next()?.getAttribute("data-next")).toBe("wait");
    expect(page.next()?.textContent).toContain(t("write.refused.wait"));
    expect(page.link()).toBeNull();
    expect(page.host.querySelector("input")?.value).toBe("acme/notes");
    page.world.reason = null;
    await page.press(t("write.refused.again"));
    expect(page.sent()).toEqual(["acme/notes", "acme/notes"]);
    expect(page.next()).toBeNull();
  });

  it("決めた形でない本文の 429 を受けたら、入力を残して待てばよいことを出し、もう一度押すと同じ内容を送る", async () => {
    const page = show();
    page.world.http = { status: 429, body: { message: "Too Many Requests" } };
    await page.refuse("too_many_requests");
    expect(page.host.querySelector('[role="alert"]')?.textContent).toBe(t("errors.reason.too_many_requests"));
    expect(page.next()?.getAttribute("data-next")).toBe("wait");
    expect(page.next()?.textContent).toContain(t("write.refused.wait"));
    expect(page.host.querySelector("input")?.value).toBe("acme/notes");
    Object.assign(page.world, { http: null, reason: null });
    await page.press(t("write.refused.again"));
    expect(page.sent()).toEqual(["acme/notes", "acme/notes"]);
    expect(page.next()).toBeNull();
  });

  it.each([
    [{ now: 64, limit: 64, unit: "items", reduce: "remove" }, "64 件", "64 件"],
    [{ now: 32_769, limit: 32_768, unit: "bytes", reduce: "shrink" }, "32,769 バイト", "32,768 バイト"],
    [{ now: 18, limit: 16, unit: "GB", reduce: "stop" }, "18 GB", "16 GB"],
    [{ now: 120, limit: 100, unit: "percent", reduce: "raise" }, "120%", "100%"],
  ] as const)("待っても通らない上限で断られ、値が届いたら、今の値・上限・減らし方を出す: %o", async (capacity, now, limit) => {
    const page = show();
    page.world.capacity = capacity;
    await page.refuse("machine_limit_reached");
    const text = page.host.querySelector('[data-part="refusal-capacity"]')?.textContent;
    expect(text).toContain(t("write.refused.capacity.amounts", { now, limit }));
    expect(text).toContain(t(`write.refused.capacity.reduce.${capacity.reduce}`));
  });

  it("上限の値が届かなければ、理由だけを出す", async () => {
    const page = show();
    await page.refuse("machine_limit_reached");
    expect(page.host.querySelector('[role="alert"]')).not.toBeNull();
    expect(page.host.querySelector('[data-part="refusal-capacity"]')).toBeNull();
  });

  it("まだできなければ、同じ理由と一手をまた出す", async () => {
    const page = show();
    await page.refuse("runtime_outdated");
    await page.press(t("write.refused.again"));
    expect(page.sent()).toHaveLength(2);
    expect(page.next()?.getAttribute("data-next")).toBe("update");
  });

  it("フロントがつながっていない間に押しても、送らず、断られた内容を失わない", async () => {
    const page = show();
    await page.refuse("machine_offline");
    page.world.online = false;
    await page.press(t("write.refused.again"));
    expect(page.sent()).toHaveLength(1);
    expect(page.host.textContent).toContain(t("common.needsConnection"));
    Object.assign(page.world, { online: true, reason: null });
    await page.press(t("write.refused.again"));
    expect(page.sent()).toEqual(["acme/notes", "acme/notes"]);
  });

  it("リポジトリを登録できない人には、リンクの代わりに、オーナーに頼む文を出す", async () => {
    const page = show({ role: "member" });
    await page.refuse("repo_not_in_project");
    expect(page.link()).toBeNull();
    expect(page.next()?.textContent).toContain(t("screens.approvals.hold.askOwner"));
  });

  it("ビギナーモードでも、起きたことの下に一手を出す", async () => {
    const page = show({ guideMode: "beginner" });
    await page.refuse("machine_offline");
    expect(page.host.querySelector('[data-part="failure-next"]')?.textContent).toBe(t("write.refused.first"));
    expect(page.link()?.getAttribute("href")).toBe("/me/machines");
  });

  it("ほかの理由で断られたら、理由だけを出す", async () => {
    const page = show();
    await page.refuse("sessions_not_stopped");
    expect(page.host.querySelector('[role="alert"]')?.textContent).toBe(t("errors.reason.sessions_not_stopped"));
    expect(page.next()).toBeNull();
  });
});

describe("セッションを指す操作を断られたとき（#3656）", () => {
  const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
  const ids = { machine_id: MACHINE, session_id: SESSION };
  const HAND = { project_id: PROJECT, repository: "acme/web", private: true, texts: { theme: "請求", mvv: null, issues: [] }, read: "0".repeat(64) };
  const PRESSES: readonly (readonly [string, string, unknown])[] = [
    ["再開", "session_containers.resume", {}],
    ["一時停止", "session_containers.pause", {}],
    ["実行の続き", "session_runs.continue", { issue: 1, updated_at: "2026-01-02T23:59:00.000Z" }],
  ];

  function Press({ client, op, values }: { client: RouteClient<"R17">; op: string; values: unknown }) {
    const action = useSettingsAction(client, io, { returnTo: "/", failed: "local.answer.actionFailed" });
    return (
      <>
        <button onClick={() => action.run(op, values, { ids }, "result.confirmed")}>送る</button>
        <ActionNotes action={action} online />
      </>
    );
  }

  const press = async (op: string, values: unknown, reason: string) => {
    const { client, calls } = clientOf({ [op]: () => ({ ok: false, status: 409, reason }) });
    const feed = { ...NO_FEED, teams: [{ team_id: "team_a", my_role: "owner" }], projects: [{ project_id: PROJECT, team_id: "team_a" }], containers: [{ ...ids, project_id: PROJECT, repository: "acme/web" }] } as unknown as typeof NO_FEED;
    const { host } = render(
      <SessionFeedContext value={feed}>
        <Press client={client as unknown as RouteClient<"R17">} op={op} values={values} />
      </SessionFeedContext>,
    );
    click(buttonNamed(host, "送る"));
    await settle();
    return { host, calls, link: host.querySelector<HTMLAnchorElement>('[data-part="refusal-next"] a') };
  };

  it.each(PRESSES)("%s: 版が古い・つながっていない・未登録のそれぞれで、理由と次の一手を出し、ひとりでに送り直さない", async (_name, op, values) => {
    for (const [reason, href] of [
      ["runtime_outdated", `/me/machines?machine=${MACHINE}&item=environment`],
      ["containers_unavailable", `/me/machines?machine=${MACHINE}&item=environment`],
      ["github_not_linked", "/me?item=logins"],
      ["repo_not_in_project", `${projectSettingsPath(PROJECT)}?item=repositories`],
    ] as const) {
      const { host, calls, link } = await press(op, values, reason);
      expect(host.textContent).toContain(t(reasonKey(reason)));
      expect(link?.getAttribute("href")).toBe(href);
      expect(calls).toHaveLength(1);
      unmountAll();
    }
  });

  it("引継ぎ（既存のプロジェクトへ伝える）を未登録で断られたら、送信先のプロジェクトの登録へ進む", () => {
    const target = refusalTargetOf(ids, HAND, { project_id: "prj_work" });
    expect(refusalNextOf("repo_not_in_project", target)).toEqual({ kind: "register", projectId: PROJECT });
    expect(refusalNextOf("runtime_outdated", target)).toMatchObject({ kind: "update", href: `/me/machines?machine=${MACHINE}&item=environment` });
  });
});
