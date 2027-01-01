import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { keptDrafts } from "../src/screens/local/kept-draft.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { SettingPlans } from "../src/screens/local/setting-plans.tsx";
import { registeredTool } from "../src/screens/secret-parts.tsx";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// シークレットの入力のカード（#2184。docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」と「守り」）。値は作り物

type Row = Record<string, unknown>;
const VALUE = "example-secret-value-2184";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const PLAN = "spl_01935b4e-7c2a-7d10-8f3e-00000000f601";
const SECRET = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
// カードを出したミッションのセッション
const TALK = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e202", session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e421" };
const NPM = { kind: "secret_entry", place: { holder: "user", project_ids: [PROJECT] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm" };
// 案に用途が無ければ、登録のページと同じ、ツールの一覧の文が入る
const PURPOSE = registeredTool("npm")!.description.ja;
const FRAME: FrameState = { projectNames: new Map([[PROJECT, "acme-web"]]), projectTeams: new Map(), teams: [], role: () => "owner" };
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const entry = (change: Row, state = "open"): Row => ({ change, before: {}, names: { team: null, project: null, machine: null }, state });
const registered = (over: Row = {}): Row => ({ secret_id: SECRET, name: "NPM_TOKEN", kind: "env", has_value: true, version: 3, ...over });

type Options = { changes?: Row[]; on?: boolean; secrets?: Row[]; create?: () => unknown; feed?: SessionFeed; checks?: Row[]; give?: () => unknown; groups?: () => unknown };
async function open({ changes = [entry(NPM)], on = true, secrets = [], create = () => ({ ok: true, item: registered() }), feed = NO_FEED, checks = [], give = () => ({ ok: true, item: {} }), groups }: Options = {}) {
  const world = { changes, secrets, checks };
  const { client, calls } = clientOf({
    "setting_plans.list": () => list([{ plan_id: PLAN, ...TALK, direct: false, changes: world.changes, created_at: "2026-01-02T23:59:00.000Z", expires_at: "2026-01-03T23:59:00.000Z" }]),
    "secrets.list": () => list(world.secrets),
    "account_groups.list": () => groups!(),
    "secrets.create": () => {
      const reply = create() as { ok: boolean; item?: Row };
      if (reply.ok) world.secrets = [...world.secrets, reply.item!];
      return reply;
    },
    "secrets.update": () => ({ ok: true, item: registered({ version: 4 }) }),
    "session_secrets.give": give,
    "secret_checks.list": () => list(world.checks),
    "secret_checks.create": () => ({ ok: true, item: {} }),
    "setting_plans.apply": (item) => {
      world.changes = world.changes.map((one, index) => (index === item["index"] ? { ...one, state: "applied" } : one));
      return { ok: true, item: { plan_id: PLAN, index: item["index"], secret_id: SECRET } };
    },
  });
  const show = async () => {
    const { host } = render(
      <FeatureFlagsContext value={new Map([["mission_scenarios", on], ["account_groups", groups !== undefined]])}>
        <SessionFeedContext value={feed}>
          <SettingPlans client={client as unknown as RouteClient<"R17">} io={io} frame={FRAME} machineId={TALK.machine_id} sessionId={TALK.session_id} ready kept={keptDrafts(sessionStorage, "usr_example-a", "talk")} onShown={() => {}} />
        </SessionFeedContext>
      </FeatureFlagsContext>,
    );
    await settle();
    return host;
  };
  const writes = () => calls.filter(({ name }) => !name.endsWith(".list")).map(({ name, item: { idempotency_key: _, ...item } }) => ({ name, item }));
  return { host: await show(), show, writes };
}
const fieldOf = (host: HTMLElement, label: string) => {
  const found = [...host.querySelectorAll("label")].find((one) => one.textContent === label);
  return found === undefined ? null : host.querySelector<HTMLInputElement>(`#${CSS.escape(found.htmlFor)}`);
};
const choose = (host: HTMLElement, label: string, value: string) => {
  const select = [...host.querySelectorAll("label")].find((one) => one.textContent === label)!;
  const field = host.querySelector<HTMLSelectElement>(`#${CSS.escape(select.htmlFor)}`)!;
  act(() => {
    field.value = value;
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
};
const registerButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find(({ textContent }) => textContent === "登録");
const stored = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.documentElement.outerHTML]);

beforeEach(() => {
  installLocks();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(unmountAll);

describe("預けた値を使う案（#3984）", () => {
  const HELD = { ...NPM, name: "ACME_SIGNING_KEY", held: "hld_01935b4e-7c2a-7d10-8f3e-00000000c001", held_bytes: 64 };

  it("入力のカードを出さない", async () => {
    const { host } = await open({ changes: [entry(HELD)] });
    expect(host.querySelector('[data-part="secret-entries"]')).toBeNull();
    expect(host.querySelectorAll("input")).toHaveLength(0);
    expect(host.textContent).toContain("ACME_SIGNING_KEY");
  });

  it("本人が値を入れる案と混ざっていれば、カードには本人が入れるものだけを出す", async () => {
    const { host } = await open({ changes: [entry(HELD), entry(NPM)] });
    const card = host.querySelector('[data-part="secret-entries"]')!;
    expect(card.textContent).toContain("NPM_TOKEN");
    expect(card.textContent).not.toContain("ACME_SIGNING_KEY");
    expect(registerButton(host)).toBeDefined();
  });
});

describe("登録", () => {
  it("開いただけでは何も送らず、値は secrets.create だけが運び、案の確定には ID だけを送る", async () => {
    const { host, writes } = await open();
    expect(writes()).toEqual([]);
    expect(registerButton(host)!.disabled).toBe(true);
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    // 結果を待たずに消える
    expect(fieldOf(host, "アクセストークン")?.value ?? "").toBe("");
    await settle();
    expect(writes()).toEqual([
      { name: "secrets.create", item: { holder: "user", name: "NPM_TOKEN", kind: "env", delivery: "ask", tool: "npm", description: PURPOSE, project_ids: [PROJECT], value: VALUE } },
      { name: "setting_plans.apply", item: { plan_id: PLAN, index: 0, change: { ...NPM, description: PURPOSE, secret_id: SECRET } } },
    ]);
    expect(host.querySelector('[data-part="secret-entry"]')?.textContent).toContain("NPM_TOKEN ✓登録しました");
    expect(host.querySelector("input")).toBeNull();
  });

  it("断られたら、値の欄を空にして理由を出し、案を確定しない", async () => {
    const { host, writes } = await open({ create: () => ({ ok: false, status: 400, reason: "cloud_key_not_allowed" }) });
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.create"]);
    expect(fieldOf(host, "アクセストークン")!.value).toBe("");
    expect(host.querySelector('[role="alert"]')?.textContent).not.toBe("");
    expect(stored()).not.toContain(VALUE);
  });

  it("登録済みの名前なら値だけを入れ替え、登録済みの値のまま使うこともできる", async () => {
    const replaced = await open({ secrets: [registered()] });
    typeInto(fieldOf(replaced.host, "アクセストークン"), VALUE);
    click(registerButton(replaced.host));
    await settle();
    expect(replaced.writes()[0]).toEqual({ name: "secrets.update", item: { holder: "user", secret_id: SECRET, version: 3, value: VALUE } });
    unmountAll();
    const kept = await open({ secrets: [registered()] });
    click(buttonNamed(kept.host, "登録済みの値を使う"));
    await settle();
    expect(kept.writes().map(({ name }) => name)).toEqual(["setting_plans.apply"]);
  });

  it("値が 2 つ以上のツールは 1 枚に並べ、入れたものだけを 1 件ずつ送る。残りは入れられるまま残る", async () => {
    const slack = (name: string) => entry({ ...NPM, tool: "slack", name });
    const { host, writes } = await open({ changes: [slack("SLACK_BOT_TOKEN"), slack("SLACK_CHANNEL_ID"), slack("SLACK_TEAM_ID")] });
    expect(host.querySelectorAll('[data-part="secret-entry"]')).toHaveLength(1);
    typeInto(fieldOf(host, "Bot User OAuth Token"), VALUE);
    typeInto(fieldOf(host, "チームの ID"), "T-example");
    click(registerButton(host));
    await settle();
    expect(writes().map(({ name, item }) => [name, item["name"] ?? item["index"]])).toEqual([["secrets.create", "SLACK_BOT_TOKEN"], ["setting_plans.apply", 0], ["secrets.create", "SLACK_TEAM_ID"], ["setting_plans.apply", 2]]);
    expect(fieldOf(host, "チャンネルの ID")).not.toBeNull();
    expect(fieldOf(host, "Bot User OAuth Token")).toBeNull();
  });

  it("ファイルは端末の中で読み、名前を送らない。上限を超えるファイルは読まずに理由を出す", async () => {
    const { host, writes } = await open({ changes: [entry({ ...NPM, tool: "kubernetes", name: "KUBECONFIG", secret_kind: "file" })] });
    const pick = async (file: File) => {
      const picker = host.querySelector<HTMLInputElement>('input[type="file"]')!;
      Object.defineProperty(picker, "files", { value: [file], configurable: true });
      act(() => void picker.dispatchEvent(new Event("change", { bubbles: true })));
      await settle();
    };
    await pick(new File(["x".repeat(32_769)], "large.yaml"));
    expect(host.textContent).toContain("値が長すぎます");
    expect(registerButton(host)!.disabled).toBe(true);
    await pick(new File([VALUE], "private-name.yaml"));
    click(registerButton(host));
    await settle();
    expect(writes()[0]!.item["value"]).toBe(VALUE);
    expect(JSON.stringify(writes())).not.toContain("private-name");
  });
});

// 現状固定（#3206）。カードを部品に分ける前に、ほかのテストが通らない分岐を固定する
describe("アカウントグループの一覧", () => {
  const OWN = { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa01", name: "example-own" };
  const OTHER = { account_group: "acg_01935b4e-7c2a-7d10-8f3e-00000000fa02", name: "example-other" };
  const unread = () => ({ ok: false, status: 500, reason: "internal" });
  const taken = registered({ account_group: OTHER.account_group });
  const NOTICE = '[data-part="groups-unread"]';

  it.each([
    ["同じ名前が登録済み", [taken]],
    ["登録済みのものが無い", []],
  ])("読めなければ、値を入れても登録も上書きもせず、理由を出す。もう一度読めたら、グループを選んで登録できる（%s）", async (_, secrets) => {
    let reply: () => unknown = unread;
    const { host, writes } = await open({ secrets, groups: () => reply() });
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    expect(host.querySelector(NOTICE)?.getAttribute("role")).toBe("alert");
    expect(registerButton(host)!.disabled).toBe(true);
    expect(buttonNamed(host, "登録済みの値を使う")).toBeUndefined();
    click(registerButton(host));
    await settle();
    expect(writes()).toEqual([]);

    reply = () => list([OWN, OTHER]);
    click(buttonNamed(host, "もう一度"));
    await settle();
    expect(host.querySelector(NOTICE)).toBeNull();
    // 読み直しても、入れた値は残る。選ぶまでは登録できない
    expect(fieldOf(host, "アクセストークン")!.value).toBe(VALUE);
    expect(registerButton(host)!.disabled).toBe(true);
    choose(host, "アカウントグループ", OWN.account_group);
    click(registerButton(host));
    await settle();
    expect(writes()[0]).toMatchObject({ name: "secrets.create", item: { account_group: OWN.account_group, value: VALUE } });
    expect(writes()[1]).toMatchObject({ name: "setting_plans.apply" });
    expect(writes()[1]!.item).not.toHaveProperty("change.account_group");
  });

  it("前に読めていても、読み直しに失敗したら、登録済みの値の上書きも使い回しもさせない", async () => {
    let reply: () => unknown = () => list([OWN]);
    const { host, writes } = await open({ changes: [entry(NPM), entry({ ...NPM, name: "NPM_TOKEN_B" })], secrets: [taken, registered({ secret_id: SECRET.replace("f401", "f402"), name: "NPM_TOKEN_B", account_group: OTHER.account_group })], groups: () => reply() });
    reply = unread;
    // 1 件目を確定すると、一覧を読み直す
    click(buttonNamed(host, "登録済みの値を使う"));
    await settle();
    const before = writes().length;
    typeInto(host.querySelector<HTMLInputElement>('[data-entry="1"] input[type="password"]'), VALUE);
    expect(host.querySelector(NOTICE)).not.toBeNull();
    expect(registerButton(host)!.disabled).toBe(true);
    expect(buttonNamed(host, "登録済みの値を使う")!.disabled).toBe(true);
    expect(writes()).toHaveLength(before);
  });

  it("グループが 1 つの人は、選ぶ欄も理由も出ず、登録済みの名前なら値だけを入れ替える", async () => {
    const { host, writes } = await open({ secrets: [registered({ account_group: OWN.account_group })], groups: () => list([OWN]) });
    expect(host.querySelector(NOTICE)).toBeNull();
    expect(fieldOf(host, "アカウントグループ")).toBeNull();
    expect(host.textContent).not.toContain("グループ");
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    await settle();
    expect(writes()[0]).toEqual({ name: "secrets.update", item: { holder: "user", secret_id: SECRET, version: 3, value: VALUE } });
  });

  it("登録先がプロジェクトなら、読めなくても登録できる", async () => {
    const { host, writes } = await open({ changes: [entry({ ...NPM, place: { holder: "project", project_id: PROJECT } })], groups: unread });
    expect(host.querySelector(NOTICE)).toBeNull();
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    await settle();
    expect(writes()[0]).toMatchObject({ name: "secrets.create", item: { holder: "project", project_id: PROJECT } });
  });
});

describe("登録先・渡すとき・欄の検査", () => {
  it("登録先をプロジェクトに、渡すときを「いつも」に替えると、その値で登録して案を確定する", async () => {
    const { host, writes } = await open();
    const card = host.querySelector('[data-part="secret-entry"]')!;
    expect(card.textContent).toContain("acme-web");
    choose(host, "登録先", "project");
    choose(host, "渡すとき", "always");
    expect(card.querySelector('a[href="/me?item=secrets"]')).not.toBeNull();
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    await settle();
    const place = { holder: "project", project_id: PROJECT };
    expect(writes()).toEqual([
      { name: "secrets.create", item: { ...place, name: "NPM_TOKEN", kind: "env", delivery: "always", tool: "npm", description: PURPOSE, value: VALUE } },
      { name: "setting_plans.apply", item: { plan_id: PLAN, index: 0, change: { ...NPM, place, delivery: "always", description: PURPOSE, secret_id: SECRET } } },
    ]);
  });

  it("登録先がチームなら、チームの名前とチームの設定へのリンクを出し、ツールの分からない案は題を名前にする", async () => {
    const { tool: _, ...plain } = NPM;
    const { host } = await open({ changes: [entry({ ...plain, place: { holder: "team", team_id: "tm_example", project_ids: [] }, name: "ACME_TOKEN" })] });
    const card = host.querySelector('[data-part="secret-entry"]')!;
    expect(card.querySelector("h2")?.textContent).toBe("ACME_TOKEN");
    expect(card.querySelector("details")).toBeNull();
    expect([...card.querySelectorAll("select")].map((one) => [...one.options].map(({ value, text }) => [value, text]))[0]).toEqual([["team", expect.stringContaining("tm_example")], ["user", expect.any(String)]]);
    expect([...card.querySelectorAll("a")].map((one) => one.getAttribute("href"))).toContain("/t/tm_example?item=secrets");
  });

  it("名前が形に合わなければ、理由を出して何も送らず、値を残す", async () => {
    const { host, writes } = await open();
    typeInto(fieldOf(host, "名前"), "1 bad");
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    await settle();
    expect(writes()).toEqual([]);
    expect(fieldOf(host, "名前")!.getAttribute("aria-invalid")).toBe("true");
    expect(fieldOf(host, "アクセストークン")!.value).toBe(VALUE);
  });

  it("AWS の SSO の設定は 2 つの欄で受け、片方が空なら送らず、そろえば前後の空白を除いて送る", async () => {
    const { host, writes } = await open({ changes: [entry({ ...NPM, tool: "aws_sso", name: "AWS_CONFIG_FILE", secret_kind: "file" })] });
    expect(host.querySelector('input[type="file"]')).toBeNull();
    const [url, region] = [...host.querySelectorAll<HTMLInputElement>("input")].slice(-2);
    typeInto(url!, " https://example.awsapps.com/start ");
    click(registerButton(host));
    await settle();
    expect(writes()).toEqual([]);
    typeInto(region!, "ap-northeast-1");
    click(registerButton(host));
    await settle();
    expect(writes()[0]!.item["value"]).toEqual({ start_url: "https://example.awsapps.com/start", region: "ap-northeast-1" });
  });
});

describe("端末に残さない", () => {
  it("書いて、移って戻り、送った後の、端末の保存と URL と HTML に値が無い。直した名前は残る", async () => {
    const { host, show } = await open();
    typeInto(fieldOf(host, "名前"), "ACME_NPM_TOKEN");
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    await settle();
    expect(stored()).not.toContain(VALUE);
    unmountAll();
    const again = await show();
    expect(fieldOf(again, "名前")!.value).toBe("ACME_NPM_TOKEN");
    expect(fieldOf(again, "アクセストークン")!.value).toBe("");
    typeInto(fieldOf(again, "アクセストークン"), VALUE);
    click(registerButton(again));
    await settle();
    expect(stored()).not.toContain(VALUE);
  });

  it("「登録しない」を押すと値を消してたたみ、入力を再開できる", async () => {
    const { host, writes } = await open();
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(buttonNamed(host, "登録しない"));
    expect(fieldOf(host, "アクセストークン")).toBeNull();
    click(buttonNamed(host, "入力を再開"));
    expect(fieldOf(host, "アクセストークン")!.value).toBe("");
    expect(writes()).toEqual([]);
  });
});

// 接続の確認（#2550。docs/nd-factory/detail/secrets.md の「カードでの接続の確認」）
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SESSION = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const CHECK_BUTTON = "登録して接続を確認";
const container = (over: Row = {}): Row => ({ machine_id: MACHINE, session_id: SESSION, project_id: PROJECT, repository: "acme/web", name: "ログインの改善", state: "running", consultation: null, ...over });
const feedOf = ({ capable = true, containers = [container()] }: { capable?: boolean; containers?: Row[] } = {}) =>
  ({ ...NO_FEED, kind: "ready", machines: [{ machine_id: MACHINE, state: "online", secret_check: capable }], containers }) as unknown as SessionFeed;
const checkOf = (over: Row = {}): Row => ({ check_id: "sck_example", project_id: PROJECT, secret_id: SECRET, name: "NPM_TOKEN", state: "done", session: { machine_id: MACHINE, session_id: SESSION }, result: "connected", created_at: "2026-01-03T00:01:00.000Z", updated_at: "2026-01-03T00:01:00.000Z", ...over });
const buttonOf = (host: HTMLElement, name: string) => [...host.querySelectorAll("button")].find(({ textContent }) => textContent === name);
const resultOf = (host: HTMLElement) => host.querySelector('[data-part="secret-check"]');
/** 登録を終えたカード */
const done = { changes: [entry(NPM, "applied")], secrets: [registered({ value_updated_at: "2026-01-03T00:00:00.000Z" })] };

describe("登録に続く接続の確認", () => {
  it("押すまで何も送らず、押すと登録・確定・渡す・確認の順に送る。値は secrets.create だけが運ぶ", async () => {
    const { host, writes } = await open({ feed: feedOf() });
    expect(host.querySelector('[data-part="check-note"]')?.textContent).toContain("ログインの改善");
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    await settle();
    expect(writes()).toEqual([]);
    click(buttonNamed(host, CHECK_BUTTON));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.create", "setting_plans.apply", "session_secrets.give", "secret_checks.create"]);
    expect(writes()[2]!.item).toEqual({ machine_id: MACHINE, session_id: SESSION, secret_ids: [SECRET] });
    expect(writes()[3]!.item).toEqual({ project_id: PROJECT, secret_id: SECRET, notify: TALK });
    expect(JSON.stringify(writes().slice(1))).not.toContain(VALUE);
    expect(stored()).not.toContain(VALUE);
  });

  it("もう渡してあるセッションには、渡さずに確認だけを頼む", async () => {
    const { host, writes } = await open({ feed: feedOf({ containers: [container({ secret_ids: [SECRET] })] }), secrets: [registered()] });
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(buttonNamed(host, CHECK_BUTTON));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.update", "setting_plans.apply", "secret_checks.create"]);
  });

  it("渡せなければ確認を頼まず、理由を出す。登録は済んだまま残り、確認をやり直せる", async () => {
    const { host, writes } = await open({ feed: feedOf(), give: () => ({ ok: false, status: 409, reason: "too_many_secrets" }) });
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(buttonNamed(host, CHECK_BUTTON));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.create", "setting_plans.apply", "session_secrets.give"]);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    // API が値を返さなければ、理由の文だけを出す
    expect(capacityTextOf(host)).toBeUndefined();
    expect(buttonOf(host, "接続を確認")).toBeDefined();
  });

  it("渡せる数の上限で断られ、API が値を返したら、理由の文と一緒に今の値・上限・減らし方を出す", async () => {
    const reply = refusedAtLimit("too_many_secrets", 65, 64);
    const { host } = await open({ feed: feedOf(), give: () => reply });
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(buttonNamed(host, CHECK_BUTTON));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("64 件までです");
    expect(capacityTextOf(host)).toBe(capacityWords(reply.capacity));
  });

  it.each([
    ["動いているセッションが無い", []],
    ["ミッションのセッションしか動いていない", [container({ consultation: { mission: true } })]],
    ["止まっている", [container({ state: "stopped" })]],
  ])("%s なら、渡さずに頼み、「セッションを始めると確認します」と出す", async (_case, containers) => {
    const { host, writes } = await open({ feed: feedOf({ containers }), checks: [checkOf({ state: "requested", session: null, result: null })] });
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(buttonNamed(host, CHECK_BUTTON));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.create", "setting_plans.apply", "secret_checks.create"]);
    expect(resultOf(host)?.textContent).toContain("セッションを始めると確認します");
  });

  it("PC が secret_check を知らせていなければ、「登録」のまま登録だけを行い、更新を案内する", async () => {
    const { host, writes } = await open({ feed: feedOf({ capable: false }) });
    expect(buttonOf(host, CHECK_BUTTON)).toBeUndefined();
    expect(host.textContent).toContain("対応するバージョンに更新すると、接続を確認できます");
    expect(host.querySelector('[data-next="update"] a')?.getAttribute("href")).toBe("/me/machines");
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    click(registerButton(host));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.create", "setting_plans.apply"]);
  });

  it("値が 2 つ以上のツールは、一部だけの登録では確認せず、そろったときにまとめて渡して確認する", async () => {
    const slack = (name: string) => entry({ ...NPM, tool: "slack", name });
    const ids: Row = { SLACK_BOT_TOKEN: SECRET, SLACK_CHANNEL_ID: "sec_01935b4e-7c2a-7d10-8f3e-00000000f402" };
    const created = ["SLACK_BOT_TOKEN", "SLACK_CHANNEL_ID"];
    const { host, writes } = await open({ feed: feedOf(), changes: [slack("SLACK_BOT_TOKEN"), slack("SLACK_CHANNEL_ID")], create: () => { const name = created.shift()!; return { ok: true, item: registered({ name, secret_id: ids[name] }) }; } });
    typeInto(fieldOf(host, "Bot User OAuth Token"), VALUE);
    click(registerButton(host));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.create", "setting_plans.apply"]);
    typeInto(fieldOf(host, "チャンネルの ID"), "C-example");
    click(buttonNamed(host, CHECK_BUTTON));
    await settle();
    expect(writes().slice(4).map(({ name, item }) => [name, item["secret_ids"] ?? item["secret_id"]])).toEqual([["session_secrets.give", Object.values(ids)], ["secret_checks.create", SECRET]]);
  });
});

describe("接続の確認の結果", () => {
  const ACTIONS = ["値を入力し直す", "もう一度確認", "セッションを開いてログイン"];
  it.each([
    ["connected", "接続できました", []],
    ["wrong_value", "値が違うか、無効になっています", ["値を入力し直す"]],
    ["expired", "期限切れか、取り消されています", ["値を入力し直す"]],
    ["forbidden", "権限が足りません", ["もう一度確認"]],
    // ログインの後に確かめ直せるよう、2 つを出す
    ["login_required", "ログインが必要です", ["もう一度確認", "セッションを開いてログイン"]],
    ["unreachable", "接続先に届きませんでした", ["もう一度確認"]],
    ["busy", "接続先が混んでいます", ["もう一度確認"]],
    ["unverified", "接続は未確認です", []],
  ])("%s は「%s」と、次にすることを出す。開いただけでは何も送らない", async (result, title, actions) => {
    const { host, writes } = await open({ ...done, feed: feedOf(), checks: [checkOf({ result })] });
    const shown = resultOf(host)!;
    expect(shown.getAttribute("data-result")).toBe(result);
    expect(shown.textContent).toContain(title);
    expect(ACTIONS.filter((name) => [...shown.querySelectorAll("button, a")].some(({ textContent }) => textContent === name))).toEqual(actions);
    expect(writes()).toEqual([]);
  });

  it("確認を待つ間に PC がつながっていなければ、理由と接続の確認へ進む一手を出す", async () => {
    const feed = feedOf();
    const offline = { ...feed, machines: feed.machines.map((machine) => ({ ...machine, state: "offline" })) } as SessionFeed;
    const { host } = await open({ ...done, feed: offline, checks: [checkOf({ state: "requested", session: null, result: null })] });
    expect(resultOf(host)?.textContent).toContain("PC に接続できません");
    expect(resultOf(host)?.querySelector('[data-next="connect"] a')?.getAttribute("href")).toBe("/me/machines");
  });

  it("渡した後は確認中と出し、結果が届かなければ、もう一度確認できる", async () => {
    const waiting = await open({ ...done, feed: feedOf(), checks: [checkOf({ state: "handed", result: null })] });
    expect(resultOf(waiting.host)?.textContent).toContain("接続を確認しています");
    unmountAll();
    const { host, writes } = await open({ ...done, feed: feedOf({ containers: [container({ secret_ids: [SECRET] })] }), checks: [checkOf({ state: "expired", result: null })] });
    click(buttonNamed(host, "もう一度確認"));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secret_checks.create"]);
  });

  it.each([
    ["接続を確認", []],
    ["もう一度確認", [checkOf({ state: "expired", result: null, session: { machine_id: MACHINE, session_id: "ses_stopped" } })]],
    ["もう一度確認", [checkOf({ result: "login_required" })]],
  ])("まだ渡していないセッションがあれば、「%s」を押す前に、渡す相手の名前を出す", async (button, checks) => {
    const { host, writes } = await open({ ...done, feed: feedOf(), checks });
    expect(host.querySelector('[data-part="check-note"]')?.textContent).toBe("押すと、動いているセッション「ログインの改善」に渡し、接続を確認します。");
    expect(writes()).toEqual([]);
    click(buttonNamed(host, button));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["session_secrets.give", "secret_checks.create"]);
    expect(writes()[0]!.item).toEqual({ machine_id: MACHINE, session_id: SESSION, secret_ids: [SECRET] });
  });

  it("値が 2 つ以上のツールで、一部だけ渡してあるときも、渡す相手の名前を出す", async () => {
    const slack = (name: string) => entry({ ...NPM, tool: "slack", name }, "applied");
    const other = "sec_01935b4e-7c2a-7d10-8f3e-00000000f402";
    const { host } = await open({ changes: [slack("SLACK_BOT_TOKEN"), slack("SLACK_CHANNEL_ID")], secrets: [registered({ name: "SLACK_BOT_TOKEN" }), registered({ name: "SLACK_CHANNEL_ID", secret_id: other })], feed: feedOf({ containers: [container({ secret_ids: [SECRET] })] }) });
    expect(host.querySelector('[data-part="check-note"]')?.textContent).toContain("ログインの改善");
  });

  it.each([
    ["もう渡してある", [container({ secret_ids: [SECRET] })]],
    ["動いているセッションが無い", []],
  ])("%s なら、渡さないので、渡す相手を出さない", async (_case, containers) => {
    const { host, writes } = await open({ ...done, feed: feedOf({ containers }) });
    expect(host.querySelector('[data-part="check-note"]')).toBeNull();
    click(buttonNamed(host, "接続を確認"));
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secret_checks.create"]);
  });

  it("値を入れ替える前の結果と、ほかのシークレットの結果は出さない", async () => {
    const { host } = await open({ ...done, feed: feedOf(), checks: [checkOf({ secret_id: "sec_other" }), checkOf({ result: "wrong_value", created_at: "2026-01-02T00:00:00.000Z" })] });
    expect(resultOf(host)).toBeNull();
    expect(buttonOf(host, "接続を確認")).toBeDefined();
  });

  it("値を入力し直すと、値だけを入れ替えてもう一度確認する。案は確定し直さず、値はどこにも残らない", async () => {
    const { host, writes } = await open({ ...done, feed: feedOf({ containers: [container({ secret_ids: [SECRET] })] }), checks: [checkOf({ result: "wrong_value" })] });
    click(buttonNamed(host, "値を入力し直す"));
    typeInto(fieldOf(host, "アクセストークン"), VALUE);
    await settle();
    expect(stored()).not.toContain(VALUE);
    click(buttonNamed(host, CHECK_BUTTON));
    expect(fieldOf(host, "アクセストークン")).toBeNull();
    await settle();
    expect(writes().map(({ name }) => name)).toEqual(["secrets.update", "secret_checks.create"]);
    expect(writes()[0]!.item).toMatchObject({ secret_id: SECRET, version: 3, value: VALUE });
    expect(stored()).not.toContain(VALUE);
  });
});

it("トグル mission_scenarios が Off なら、カードを出さない", async () => {
  const { host, writes } = await open({ ...done, on: false, feed: feedOf(), checks: [checkOf()] });
  expect(host.textContent).toBe("");
  expect(writes()).toEqual([]);
});
