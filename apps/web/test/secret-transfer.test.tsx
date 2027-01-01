import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { SecretTransfer } from "../src/screens/secret-transfer.tsx";
import type { GroupScope } from "../src/screens/shared/account-groups.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// 「PC から転送」（docs/nd-factory/secret-transfer.md の「フロント」）の候補の一覧と確定。探してから結果が出るまでの通しは e2e/secret-transfer.spec.ts が見る

type Row = Record<string, unknown>;
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SCAN = "scn_01935b4e-7c2a-7d10-8f3e-00000000e901";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const AT = "2026-01-02T00:00:00.000Z";
const FRAME = { projectNames: new Map([[PROJECT, "acme-web"]]), projectTeams: new Map([[PROJECT, TEAM]]), teams: [], role: () => "owner" } as unknown as FrameState;
const FEED = { ...NO_FEED, kind: "ready", machines: [{ machine_id: MACHINE, name: "acme-pc", state: "online", places: [] }] } as unknown as SessionFeed;

const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const candidate = (over: Row): Row => ({ name: null, kind: "env", location: "~/.zshrc", bytes: null, advice: "copy", reason: "secret_suffix", tool: null, delivery: "ask", selected: false, ...over });
const CANDIDATES = [
  candidate({ name: "ACME_API_TOKEN", selected: true }),
  candidate({ name: "SSH_PRIVATE_KEY_FILE", kind: "file", location: "~/.ssh/id_ed25519", bytes: 411, reason: "ssh_key", tool: "ssh" }),
  candidate({ kind: "file", location: "~/.aws/sso/cache", advice: "login", reason: "session_login", tool: "aws_sso" }),
  candidate({ name: "GH_TOKEN", advice: "refused", reason: "name_not_allowed" }),
  candidate({ name: "EDITOR", advice: "unneeded", reason: "local_setting" }),
];

const B = "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01";
/** 2 つ以上の人がページで選んでいるもの */
const scope = (selected: GroupScope["selected"], name: string): GroupScope => ({ selected, name, places: [{ value: "default", label: "自社" }, { value: B, label: "取引先 B" }, { value: "any", label: "どのグループでも使う" }] });

type Options = { holder?: Parameters<typeof SecretTransfer>[0]["holder"]; plan?: Row | null; secrets?: Row[]; candidates?: Row[]; rest?: Row; transfers?: Row[]; group?: GroupScope; state?: string; scanState?: string; reply?: () => unknown };
async function open({ holder = { holder: "user" }, plan = null, secrets = [], candidates = CANDIDATES, rest = {}, transfers = [], group, state = "online", scanState = "scanned", reply = () => ({ ok: true, item: {} }) }: Options = {}) {
  const { client, calls } = clientOf({
    "secret_scans.list": () => list([{ scan_id: SCAN, machine_id: MACHINE, state: scanState, candidates, ...rest, scanned_at: AT, plan, created_at: AT, expires_at: "2099-01-01T00:00:00.000Z" }]),
    "secret_transfers.list": () => list(transfers),
    "secrets.list": () => list(secrets),
    "secret_transfers.create": reply,
    "setting_plans.apply": () => ({ ok: true, item: {} }),
  });
  let choose: (next: GroupScope | undefined) => void = () => {};
  function Shown() {
    const [now, set] = useState(group);
    choose = set;
    return <SecretTransfer client={client as unknown as RouteClient<"R14">} io={io} frame={FRAME} holder={holder} returnTo="/me" group={now} />;
  }
  const { host } = render(
    <SessionFeedContext value={{ ...FEED, machines: FEED.machines.map((machine) => ({ ...machine, state })) } as SessionFeed}>
      <Shown />
    </SessionFeedContext>,
  );
  await settle();
  const writes = () => calls.filter(({ name }) => !name.endsWith(".list")).map(({ name, item: { idempotency_key: _, ...item } }) => ({ name, item }));
  return { host, writes, choose: (next: GroupScope | undefined) => act(() => choose(next)) };
}
const row = (host: HTMLElement, name: string) => host.querySelector<HTMLElement>(`[data-candidate="${name}"]`)!;
const box = (host: HTMLElement, name: string) => row(host, name).querySelector<HTMLInputElement>('input[type="checkbox"]');
const entry = (over: Row): Row => ({ holder: "user", team_id: null, project_ids: [], delivery: "ask", replace: false, ...over });

beforeEach(() => installLocks());
afterEach(unmountAll);

it("候補の種類・場所・大きさ・推す扱いを出し、コピーできない候補には選ぶ欄を、どの候補にも値の欄を出さない", async () => {
  const { host, writes } = await open();
  expect(row(host, "ACME_API_TOKEN").textContent).toMatch(/環境変数.*~\/\.zshrc/);
  expect(row(host, "SSH_PRIVATE_KEY_FILE").textContent).toContain("411 バイト");
  expect(host.querySelector('[data-advice="login"]')!.textContent).toContain("aws_sso のログイン");
  expect(row(host, "GH_TOKEN").textContent).toContain("NDF の認証を使ってください");
  expect(host.querySelector<HTMLDetailsElement>('[data-advice="unneeded"] details')!.open).toBe(false);
  expect(["ACME_API_TOKEN", "SSH_PRIVATE_KEY_FILE", "GH_TOKEN", "EDITOR"].map((name) => box(host, name)?.checked)).toEqual([true, false, undefined, undefined]);
  // 書く欄は、選んである候補の「何のキーか」だけ
  expect([...host.querySelectorAll('textarea, input:not([type="checkbox"])')].map((field) => (field as HTMLInputElement).labels?.[0]?.textContent)).toEqual([expect.stringContaining("何のキーか")]);
  expect(writes()).toEqual([]);
});

it("切った候補の残りの数と、全部を見る方法（探す場所）を出す。数が届いていなければ出さない", async () => {
  const note = (host: HTMLElement) => host.querySelector('[data-part="remaining"]');
  const { host } = await open({ rest: { candidates_rest: 12 } });
  expect(note(host)!.textContent).toMatch(/12 件.*全部は.*~\/\.zshrc.*~\/\.ssh/);
  expect(note((await open()).host)).toBeNull();
});

it("チームの置き場ではチームを登録先にし、登録済みの名前は選んだときだけ、用途を送らずに置き換える", async () => {
  const { host, writes } = await open({ holder: { holder: "team", team_id: TEAM }, secrets: [{ name: "ACME_API_TOKEN" }] });
  expect(row(host, "ACME_API_TOKEN").textContent).toContain("同じ名前のシークレットがあります");
  expect(box(host, "ACME_API_TOKEN")!.checked).toBe(false);
  click(box(host, "ACME_API_TOKEN"));
  click(buttonNamed(host, "選んだ 1 件を登録する"));
  await settle();
  expect(writes()).toEqual([{ name: "secret_transfers.create", item: { machine_id: MACHINE, scan_id: SCAN, entries: [entry({ candidate: 0, name: "ACME_API_TOKEN", holder: "team", team_id: TEAM, replace: true })] } }]);
});

it("前の版が書いた案（plan_id が無い）は、転送の確定として直に送る", async () => {
  const planned = entry({ candidate: 1, name: "ACME_DEPLOY_KEY", delivery: "always", note: "acme-web の反映に使う" });
  const { host, writes } = await open({ plan: { plan_id: null, session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e801", entries: [planned], created_at: AT } });
  click(buttonNamed(host, "選んだ 1 件を登録する"));
  await settle();
  const { note, ...sent } = planned;
  expect(writes()).toEqual([{ name: "secret_transfers.create", item: { machine_id: MACHINE, scan_id: SCAN, entries: [{ ...sent, description: note }] } }]);
});

it("名前がツールのものでない候補は、「何のキーか」が空なら送らず、その欄へ移る", async () => {
  const { host, writes } = await open();
  click(buttonNamed(host, "選んだ 1 件を登録する"));
  await settle();
  expect(writes()).toEqual([]);
  expect(row(host, "ACME_API_TOKEN").textContent).toContain("何のキーかを入力してください");
  const purpose = row(host, "ACME_API_TOKEN").querySelector('textarea, input:not([type="checkbox"])');
  expect(document.activeElement).toBe(purpose);
  typeInto(purpose, "在庫 API の読み取り用");
  click(buttonNamed(host, "選んだ 1 件を登録する"));
  await settle();
  expect(writes()).toEqual([{ name: "secret_transfers.create", item: { machine_id: MACHINE, scan_id: SCAN, entries: [entry({ candidate: 0, name: "ACME_API_TOKEN", description: "在庫 API の読み取り用" })] } }]);
});

it("AI の案は、案の行だけを案の名前・渡し方・プロジェクト・理由で選び、直して押すまで何も送らず、案の確定として送る", async () => {
  const plan_id = "spl_01935b4e-7c2a-7d10-8f3e-00000000f601";
  const planned = entry({ candidate: 1, name: "ACME_DEPLOY_KEY", project_ids: [PROJECT], delivery: "always", note: "acme-web の反映に使う" });
  const { host, writes } = await open({ plan: { plan_id, session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e801", entries: [planned], created_at: AT } });
  const shown = host.querySelector('[data-part="transfer-plan"]')!.textContent;
  expect(shown).toContain("acme-web の反映に使う");
  expect(shown).toContain("登録するまで何も送りません");
  expect(["ACME_API_TOKEN", "SSH_PRIVATE_KEY_FILE"].map((name) => box(host, name)!.checked)).toEqual([false, true]);
  const fields = [...row(host, "SSH_PRIVATE_KEY_FILE").querySelectorAll<HTMLInputElement>('select, textarea, input:not([type="checkbox"])')].map((field) => field.value);
  expect(fields.toSorted()).toEqual(["ACME_DEPLOY_KEY", "acme-web の反映に使う", "always"].toSorted());
  expect(writes()).toEqual([]);
  const { note, ...sent } = planned;
  click(buttonNamed(host, "選んだ 1 件を登録する"));
  await settle();
  expect(writes()).toEqual([{ name: "setting_plans.apply", item: { plan_id, index: 0, change: { kind: "secret_transfer", machine_id: MACHINE, scan_id: SCAN, entries: [{ ...sent, description: note }] } } }]);
});

describe("登録先のアカウントグループ", () => {
  const SSH = "SSH_PRIVATE_KEY_FILE";
  const KEYS = ["acme", "shop"].map((key) => candidate({ name: SSH, kind: "file", location: `~/.ssh/id_${key}`, bytes: 411, reason: "ssh_key", tool: "ssh" }));
  const rows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(`[data-candidate="${SSH}"]`)];
  const checks = (host: HTMLElement) => rows(host).map((one) => one.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
  const groupOf = (one: HTMLElement) => [...one.querySelectorAll("select")].find((select) => select.labels[0]?.textContent === `${SSH} を登録するアカウントグループ`);
  const pick = (select: HTMLSelectElement | undefined, value: string) =>
    act(() => {
      select!.value = value;
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const sentGroups = (writes: { item: Row }[]) => writes.map(({ item }) => (item["entries"] as Row[]).map(({ name, account_group, replace }) => [name, account_group, replace]));

  it("同じ名前の候補 2 つは、同じグループへは送れず、別のグループへなら両方を送る", async () => {
    const { host, writes } = await open({ candidates: KEYS, group: scope("default", "自社") });
    checks(host).forEach((check) => click(check));
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("同じアカウントグループに、同じ名前を 2 つ");
    expect((buttonNamed(host, "選んだ 2 件を「自社」に登録する") as HTMLButtonElement).disabled).toBe(true);
    pick(groupOf(rows(host)[1]!), B);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    click(buttonNamed(host, "選んだ 2 件を登録する"));
    await settle();
    expect(sentGroups(writes())).toEqual([[[SSH, "default", false], [SSH, B, false]]]);
  });

  it("登録済みの名前との重なりは、行の登録先のグループの中だけで見る", async () => {
    const { host, writes } = await open({ secrets: [{ name: "ACME_API_TOKEN", account_group: "default" }], group: scope(B, "取引先 B") });
    // 登録済みなのは別のグループなので、推すとおりに選んである
    expect(box(host, "ACME_API_TOKEN")!.checked).toBe(true);
    expect(row(host, "ACME_API_TOKEN").textContent).not.toContain("同じ名前のシークレットがあります");
    const select = [...row(host, "ACME_API_TOKEN").querySelectorAll("select")].find(({ value }) => value === B);
    pick(select, "default");
    expect(box(host, "ACME_API_TOKEN")!.checked).toBe(true);
    expect(row(host, "ACME_API_TOKEN").textContent).toContain("選ぶと値を置き換えます");
    click(buttonNamed(host, "選んだ 1 件を「自社」に登録する"));
    await settle();
    expect(sentGroups(writes())).toEqual([[["ACME_API_TOKEN", "default", true]]]);
  });

  it("行で選ばなければ、ページで選び直したグループに従い、そこに同じ名前があれば選ばない", async () => {
    const { host, choose } = await open({ secrets: [{ name: "ACME_API_TOKEN", account_group: "default" }], group: scope(B, "取引先 B") });
    expect(buttonNamed(host, "選んだ 1 件を「取引先 B」に登録する")).toBeDefined();
    choose(scope("default", "自社"));
    expect(box(host, "ACME_API_TOKEN")!.checked).toBe(false);
  });

  it("1 つだけの人には、選んでも結果でもグループを出さず、2 つ以上の人の結果には登録先の名前を出す", async () => {
    const result = (n: number, account_group: string) => ({ target: entry({ candidate: n, name: SSH }), kind: "file", location: "~/.ssh/id_acme", source_name: SSH, result: { status: "registered", reason: null, secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}` }, account_group });
    const transfers = [{ transfer_id: "stf_01935b4e-7c2a-7d10-8f3e-00000000e911", machine_id: MACHINE, scan_id: SCAN, state: "delivered", entries: [result(0, "default"), result(1, B)], created_at: AT, deliver_by: AT, delivered_at: AT }];
    const one = await open({ candidates: KEYS });
    click(checks(one.host)[0]!);
    expect(one.host.textContent).not.toContain("グループ");
    const done = await open({ transfers });
    expect(done.host.textContent).toContain("登録しました");
    expect(done.host.textContent).not.toMatch(/グループ|登録先/);
    done.choose(scope("default", "自社"));
    expect([...done.host.querySelectorAll('[data-part="result-group"]')].map((shown) => shown.textContent.trim())).toEqual(["登録先: 自社", "登録先: 取引先 B"]);
  });
});

describe("断られたときと、PC がつながっていないとき", () => {
  it.each([
    ["runtime_outdated", "update", `/me/machines?machine=${MACHINE}&item=environment`],
    ["repo_not_in_project", "register", null],
  ])("%s で断られたら、理由と次の一手を出し、入力を残し、もう一度押すと同じ内容を送る", async (reason, next, href) => {
    let refused = true;
    const { host, writes } = await open({ reply: () => (refused ? { ok: false, status: 409, reason } : { ok: true, item: {} }) });
    const purpose = () => row(host, "ACME_API_TOKEN").querySelector<HTMLInputElement>('textarea, input:not([type="checkbox"])')!;
    typeInto(purpose(), "在庫 API の読み取り用");
    click(host.querySelector('[data-part="transfer-projects"] input'));
    click(buttonNamed(host, "選んだ 1 件を登録する"));
    await settle();
    const step = host.querySelector('[data-part="refusal-next"]')!;
    expect(step.getAttribute("data-next")).toBe(next);
    // 登録へ進む一手は、オーナーでなければ頼む文になる
    if (href === null) expect(step.textContent).toContain("オーナー");
    else expect(step.querySelector("a")?.getAttribute("href")).toBe(href);
    expect(purpose().value).toBe("在庫 API の読み取り用");
    expect(writes()).toHaveLength(1);
    refused = false;
    click(buttonNamed(host, "同じ内容でもう一度"));
    await settle();
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual(writes()[0]);
  });

  it("探す依頼を PC が受け取るまで、PC がつながっていなければ、理由と接続の確認を出す", async () => {
    const offline = await open({ state: "offline", scanState: "requested" });
    expect(offline.host.querySelector('[data-part="machine-offline"]')?.textContent).toContain("PC に接続できません");
    expect(offline.host.querySelector('[data-part="machine-offline"] a')?.getAttribute("href")).toContain(MACHINE);
    unmountAll();
    const online = await open({ scanState: "requested" });
    expect(online.host.querySelector('[data-part="machine-offline"]')).toBeNull();
  });
});
