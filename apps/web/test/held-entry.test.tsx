import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { keptDrafts } from "../src/screens/local/kept-draft.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { SettingPlans } from "../src/screens/local/setting-plans.tsx";
import { choose } from "./support/project-settings-world.tsx";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 預けた値を使うシークレットの登録のカード（#3976。issues/3877/design.md の「値を出さずに登録の案へ渡す」）

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const SESSION = id("ses", "e421");
const WORK = id("prj", "a102");
const PLAN = id("spl", "f601");
const GROUPS = [id("acg", "fa01"), id("acg", "fa02")] as const;
const HELD: Row = { kind: "secret_entry", place: { holder: "project", project_id: WORK }, name: "ACME_SIGNING_KEY", secret_kind: "env", delivery: "ask", description: "署名に使う", held: id("hld", "c001"), held_bytes: 2048 };
const FRAME = { projectNames: new Map([[WORK, "acme-web"]]), projectTeams: new Map(), teams: [], role: () => "owner" } as unknown as FrameState;
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const registration = (state: string, reason: string | null = null) => ({ state, reason, deliver_by: "2099-01-01T00:00:00.000Z" });

type Options = { machine?: string | null; change?: Row; state?: string; progress?: Row; secrets?: () => unknown; groups?: Row[]; refused?: string };
async function open({ machine = "online", change = HELD, state = "open", progress, secrets = () => list([]), groups, refused }: Options = {}) {
  const row = { change, before: {}, names: { team: null, project: null, machine: null }, state, ...(progress === undefined ? {} : { registration: progress }) };
  const { client, calls } = clientOf({
    "setting_plans.list": () => list([{ plan_id: PLAN, machine_id: MACHINE, session_id: SESSION, direct: false, changes: [row], created_at: "2026-01-02T23:59:00.000Z", expires_at: "2099-01-01T00:00:00.000Z" }]),
    "secrets.list": secrets,
    "account_groups.list": () => list(groups ?? []),
    "setting_plans.apply": () => (refused === undefined ? { ok: true, item: { plan_id: PLAN, index: 0 } } : { ok: false, status: 409, reason: refused }),
  });
  const feed = (machine === null ? NO_FEED : { ...NO_FEED, kind: "ready", machines: [{ machine_id: MACHINE, state: machine }] }) as unknown as SessionFeed;
  const { host } = render(
    <FeatureFlagsContext value={new Map([["account_groups", groups !== undefined]])}>
      <SessionFeedContext value={feed}>
        <SettingPlans client={client as unknown as RouteClient<"R17">} io={io} frame={FRAME} machineId={MACHINE} sessionId={SESSION} ready kept={keptDrafts(sessionStorage, "usr_example-a", "talk")} onShown={() => {}} />
      </SessionFeedContext>
    </FeatureFlagsContext>,
  );
  await settle();
  const card = host.querySelector<HTMLElement>('[data-part="held-entry"]')!;
  return { card, button: () => buttonNamed(card, "確定して登録"), applied: () => calls.filter(({ name }) => name === "setting_plans.apply").map(({ item }) => item) };
}

beforeEach(() => {
  installLocks();
  sessionStorage.clear();
});
afterEach(unmountAll);

describe("預けた値の登録のカード", () => {
  it("名前・登録先・渡し方・大きさと、値を AI が用意したことを出す。値を入れる欄は無い", async () => {
    const { card, applied } = await open();
    for (const text of ["ACME_SIGNING_KEY", "登録先: プロジェクト「acme-web」", "渡し方: 環境変数", "渡すとき: 開始時に選んだ回だけ渡す", "大きさ: 2,048 バイト", "何に使うか: 署名に使う", "値は、このセッションの AI が用意しました"]) expect(card.textContent).toContain(text);
    expect(card.querySelectorAll("input, textarea")).toHaveLength(0);
    expect(applied()).toEqual([]);
  });

  it("確定すると、案の中身のまま送る", async () => {
    const { button, applied } = await open();
    click(button());
    await settle();
    expect(applied()).toEqual([expect.objectContaining({ plan_id: PLAN, index: 0, change: { ...HELD, replace: false } })]);
  });

  it.each([
    ["offline", "値のある PC がオフラインのため、確定できません"],
    [null, "PC がオンラインかを確認しています"],
  ])("PC がつながっていると分かるまで（%s）は確定を押せず、その理由を出す", async (machine, reason) => {
    const { card, button } = await open({ machine });
    expect(button()!.disabled).toBe(true);
    expect(card.textContent).toContain(reason);
  });

  it("同じ名前が登録済みなら、値だけを入れ替えることを読んでから、置き換えとして確定する", async () => {
    const { card, button, applied } = await open({ secrets: () => list([{ secret_id: id("sec", "b001"), name: "ACME_SIGNING_KEY", kind: "env", has_value: true }]) });
    expect(card.textContent).toContain("値だけを入れ替えます");
    click(button());
    await settle();
    expect(applied()).toEqual([expect.objectContaining({ change: { ...HELD, replace: true } })]);
  });

  it("登録先を読めなければ、置き換えになるかが分からないので確定できない", async () => {
    const { button } = await open({ secrets: () => ({ ok: false, status: 500, reason: "internal" }) });
    expect(button()!.disabled).toBe(true);
  });

  it("アカウントグループが 2 つ以上なら、本人が選ぶまで確定できない", async () => {
    const change = { ...HELD, place: { holder: "user", project_ids: [WORK] } };
    const { card, button, applied } = await open({ change, groups: [{ account_group: GROUPS[0], name: "仕事" }, { account_group: GROUPS[1], name: "個人" }] });
    expect(button()!.disabled).toBe(true);
    choose(card.querySelector("select"), GROUPS[1]);
    await settle();
    click(button());
    await settle();
    expect(applied()).toEqual([expect.objectContaining({ change: { ...change, replace: false, account_group: GROUPS[1] } })]);
  });

  it("確定した後は、PC からの登録を待っていることを出し、もう一度は確定させない", async () => {
    const { card, button } = await open({ progress: registration("waiting") });
    expect(card.textContent).toContain("PC からの登録を待っています");
    expect(button()).toBeUndefined();
  });

  it.each([
    [registration("refused", "held_value_missing"), "値を預け直して、案を出し直す"],
    [registration("refused", "name_taken"), "もう一度確定してください"],
    [registration("expired"), "PC から登録の結果が届きませんでした"],
  ])("登録できなければ（%j）、理由と次にすることを出し、もう一度確定できる", async (progress, text) => {
    const { card, button } = await open({ progress });
    expect(card.querySelector('[data-part="held-problem"]')!.textContent).toContain(text);
    expect(button()!.disabled).toBe(false);
  });

  it("確定を held_value_missing で断られたら、預け直して案を出し直すことを案内する", async () => {
    const { card, button } = await open({ refused: "held_value_missing" });
    click(button());
    await settle();
    expect(card.textContent).toContain("値を預け直して、案を出し直す");
  });

  it("登録できたら、登録したことを出し、確定のボタンを出さない", async () => {
    const { card, button } = await open({ state: "applied" });
    expect(card.textContent).toContain("登録しました");
    expect(button()).toBeUndefined();
  });
});
