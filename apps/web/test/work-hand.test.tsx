import { MVV_PREREQUISITE } from "@nd-factory/contracts/rows/local";
import { handoverDigest } from "@nd-factory/core/handover-check";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { composedTexts, HandPanel } from "../src/screens/work/hand.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { installLocks } from "./support/signout-env.ts";

// テーマの画面の「既存のプロジェクトへ伝える」（#821。docs/nd-factory/detail/work-repository.md）。値はどれも作り物

type Row = Record<string, unknown>;
const WORK = "prj_01935b4e-7c2a-7d10-8f3e-00000000a020";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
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

const FEED: SessionFeed = {
  ...NO_FEED,
  kind: "ready",
  teams: [{ team_id: TEAM, name: "acme" }],
  projects: [
    { project_id: PROJECT, team_id: TEAM, name: "acme-web" },
    { project_id: WORK, team_id: TEAM, name: "ndf-home" },
  ],
  repositories: [
    { project_id: PROJECT, github_repo: "acme/web", primary: true },
    { project_id: WORK, github_repo: "acme/notes", primary: true },
  ],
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

async function open(isPrivate: boolean) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      const result = name === "repositories.get" ? { ok: true, item: { project_id: PROJECT, repository: "acme/web", private: isPrivate } } : { ok: true, item: { session_id: SESSION_ID, state: "running" } };
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, retryAfter: null, date: null, owner: SESSION };
    },
  };
  const { host } = render(
    <SessionFeedContext value={FEED}>
      <HandPanel client={client as unknown as RouteClient<"R24">} io={io} machineId={MACHINE} sessionId={SESSION_ID} workRepository="acme/notes" workProjectId={WORK} paths={["support/theme.md", "support", "support/survey.md"]} handover={null} ask={null} />
    </SessionFeedContext>,
  );
  const select = host.querySelector<HTMLSelectElement>("select")!;
  choose(select, `${PROJECT} acme/web`);
  await settle();
  const [title, body] = [host.querySelector<HTMLInputElement>('[data-part="hand-issue"] input')!, host.querySelector<HTMLTextAreaElement>('[data-part="hand-issue"] textarea')!];
  const write = (t: string, b: string) => {
    typeInto(title, t);
    typeInto(body, b);
  };
  const mark = () => click(host.querySelector('[data-part="hand-read"]'));
  const send = buttonNamed(host, "Issue にする")!;
  return { host, calls, select, write, mark, send };
}

beforeEach(() => installLocks());
afterEach(unmountAll);

describe("既存のプロジェクトへ伝える（#821）", () => {
  it("送信先に ndf-home のリポジトリを出さない", async () => {
    const { select } = await open(true);
    expect([...select.options].map((o) => o.value)).toEqual(["", `${PROJECT} acme/web`]);
  });

  it("読める人を出し、公開の送信先なら「だれでも読めます」と出す", async () => {
    expect((await open(true)).host.querySelector('[data-part="hand-public"]')).toBeNull();
    unmountAll();
    const { host } = await open(false);
    expect(host.querySelector('[data-part="hand-readers"]')?.textContent).toContain("チーム「acme」の人");
    expect(host.querySelector('[data-part="hand-public"]')?.textContent).toContain("だれでも読めます");
  });

  it("読んだ印を付けるまで渡せず、印の後に文を変えると印が外れる", async () => {
    const { host, write, mark, send } = await open(true);
    write("請求の問い合わせ", "返事の下書きを AI が作る。");
    expect(send.disabled).toBe(true);
    mark();
    expect(send.disabled).toBe(false);
    typeInto(host.querySelector('[data-part="hand-issue"] textarea'), "返事の下書きを AI が作る。。");
    expect(host.querySelector<HTMLInputElement>('[data-part="hand-read"]')!.checked).toBe(false);
    expect(send.disabled).toBe(true);
  });

  it("読んだ文のまま、読んだときの要約を添えて送る", async () => {
    const { calls, write, mark, send } = await open(false);
    write("請求の問い合わせ", "返事の下書きを AI が作る。\n");
    mark();
    click(send);
    await settle();
    const texts = { issues: [{ title: "請求の問い合わせ", body: "返事の下書きを AI が作る。\n" }], mvv: null };
    expect(calls.find((c) => c.name === "consultations.hand")?.item).toMatchObject({ machine_id: MACHINE, session_id: SESSION_ID, project_id: PROJECT, repository: "acme/web", private: false, texts, read: handoverDigest({ repository: "acme/web", private: false, texts }) });
  });

  it.each([
    ["ndf-home のリポジトリの名前", "元は acme/notes にある", "work_repository"],
    ["テーマのパス", "support/survey.md を読む", "path"],
    ["秘密の形の文字", `${"ghp_"}${"x".repeat(36)}`, "secret"],
  ])("%sがあると、消すまで渡せない", async (_what, text, kind) => {
    const { host, write, mark, send } = await open(true);
    write("請求の問い合わせ", text);
    mark();
    expect(host.querySelector(`[data-part="hand-blocked"] [data-finding="${kind}"]`)).not.toBeNull();
    expect(send.disabled).toBe(true);
  });

  it("金額・割合・メールアドレス・敬称の付いた名前は、並べて見せて人が決める", async () => {
    const { host, write, mark, send } = await open(true);
    write("請求の問い合わせ", "山田さんの案で 120万円・3割を ops@example.com に送る");
    const found = [...host.querySelectorAll('[data-part="hand-review"] [data-finding]')].map((li) => li.getAttribute("data-finding"));
    expect(found).toEqual(expect.arrayContaining(["amount", "ratio", "email", "honorific"]));
    mark();
    expect(send.disabled).toBe(false);
  });
});

describe("composedTexts", () => {
  it("方針の見直しを頼むと、ほかの本文の末尾に前提の行を付ける", () => {
    expect(composedTexts([{ title: " 題 ", body: "本文" }], { title: "見直し", body: "Value" })).toEqual({ issues: [{ title: "題", body: `本文${MVV_PREREQUISITE}` }], mvv: { title: "見直し", body: "Value" } });
    expect(composedTexts([{ title: "題", body: "本文" }], null)).toEqual({ issues: [{ title: "題", body: "本文" }], mvv: null });
  });
});
