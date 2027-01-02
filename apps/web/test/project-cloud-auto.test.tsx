import setupsDoc from "@nd-factory/contracts/generated/dummy/cloud_setups.get.json";
import { cloudSetupProblem } from "@nd-factory/contracts/rows/local/cloud-setups";
import { createOpeningKey } from "@nd-factory/core/sealed-code";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Role } from "../src/app/operations.ts";
import { buttonNamed, click, typeInto, unmountAll } from "./support/render.tsx";
import { choose, handlerOf, PROJECT, PROJECT_ID, resetBrowser, type Row, rowsReady, section, settingsScreen, TEAM_A, until } from "./support/project-settings-world.tsx";

// クラウドの連携の「自動設定」（docs/nd-factory/detail/secrets.md の「自動設定のフロント」）。サーバーは、操作を受けて準備の行を進める作り物で代え、PC の知らせは pc() で当てる。値はすべて作り物

beforeEach(() => {
  resetBrowser();
  // 読み直しの間隔だけを、テストが進める
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

type Cloud = "aws" | "gcp";
const ACCOUNT = "123456789012";
const TRUST = { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM_A}:${PROJECT_ID}` };
const roleArn = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`;
const PROVIDER = `//iam.googleapis.com/projects/${ACCOUNT}/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory`;
const PC = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", name: "acme-pc", state: "online", cloud_setup: true };
const PC2 = { ...PC, machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e202", name: "acme-laptop" };
const FIRST = (setupsDoc as unknown as { edge: { item: { setups: Row[] } }[] }).edge.flatMap(({ item }) => item.setups)[0]!;

const candidate = (value: string, over: Row = {}) => ({ value, service_account: null, created: false, permissions: ["ReadOnlyAccess"], more_permissions: 0, ...over });
const checkOf = (cloud: Cloud, candidates: Row[] = [], over: Row = {}) => ({ revision: 3, account: { number: ACCOUNT, id: cloud === "aws" ? null : "acme-prod" }, candidates, more_candidates: 0, undecided: 0, hidden: false, ...over });
const made = (cloud: Cloud) => ({ ...candidate(cloud === "aws" ? roleArn("acme-new") : PROVIDER, { created: true, permissions: [cloud === "aws" ? "ReadOnlyAccess" : "roles/viewer"] }), hidden: false });
const setupOf = (cloud: Cloud, over: Row = {}): Row => ({ ...FIRST, cloud, machine_id: PC.machine_id, state: "requested", problem: null, ...over });

type Options = { machines?: Row[]; role?: Role; isOn?: boolean; setups?: Row[]; federation?: Row };
async function opened({ machines = [PC], role = "owner", isOn = true, setups = [], federation = {} }: Options = {}) {
  const server = { version: 1, setups: [...setups], clouds: { aws: null, gcp: null, ...federation } as Record<Cloud, Row | null> };
  let count = 0;
  const own = (cloud: unknown) => server.setups.find((row) => row["cloud"] === cloud)!;
  const step = (change: (row: Row, item: Row) => Row) => (item: Row) => {
    const row = own(item["cloud"]);
    Object.assign(row, change(row, item));
    return { ok: true, item: { setup_id: row["setup_id"], state: row["state"] } };
  };
  const view = settingsScreen(
    handlerOf({
      "projects.get": () => ({ ok: true, item: { ...PROJECT, name: "acme-web", version: server.version, cloud_federation: { ...TRUST, ...server.clouds } } }),
      "cloud_setups.get": () => ({ ok: true, item: { project_id: PROJECT_ID, setups: structuredClone(server.setups) } }),
      "cloud_setups.create": ({ cloud, machine_id }) => {
        count += 1;
        const row = setupOf(cloud as Cloud, { setup_id: `cst_01935b4e-7c2a-7d10-8f3e-0000000000${10 + count}`, machine_id });
        server.setups = [...server.setups.filter((other) => other["cloud"] !== cloud), row];
        return { ok: true, item: { setup_id: row["setup_id"], state: "requested" } };
      },
      "cloud_setups.code": step(() => ({ code_sent: true })),
      "cloud_setups.target": step((_row, { target_id, role: name }) => ({ target: { target_id, role: name } })),
      "cloud_setups.confirm": step(() => ({ state: "running" })),
      "cloud_setups.cancel": step(() => ({ state: "cancelled" })),
      "cloud_federations.update": ({ cloud, role_arn, provider, service_account, delivery }) => {
        server.version += 1;
        server.clouds[cloud as Cloud] = cloud === "aws" ? (role_arn === null ? null : { role_arn, delivery }) : provider === null ? null : { provider, service_account, delivery };
        return { ok: true, item: { project_id: PROJECT_ID, version: server.version } };
      },
    }),
    { role, feed: { kind: "ready", machines: machines as never }, flags: new Map([["cloud_setup", isOn]]) },
  );
  await rowsReady(view.host);
  const part = (cloud: Cloud) => section(view.host, "cloud-federation").querySelector<HTMLElement>(`[data-cloud="${cloud}"]`)!;
  const button = (cloud: Cloud, name: string) => buttonNamed(part(cloud), name);
  /** 押せるようになるのを待って押す */
  const press = async (cloud: Cloud, name: string) => {
    await until(() => expect(button(cloud, name)?.disabled, name).toBe(false));
    click(button(cloud, name));
  };
  /** PC の知らせを当て、次の読み直しを待つ */
  const pc = async (cloud: Cloud, over: Row) => {
    Object.assign(own(cloud), over);
    const before = view.named("cloud_setups.get").length;
    act(() => void vi.advanceTimersByTime(2_000));
    await until(() => expect(view.named("cloud_setups.get").length).toBeGreaterThan(before));
  };
  /** 保存まで終えた PC の知らせ */
  const save = async (cloud: Cloud, saved: Row = made(cloud)) => {
    server.version += 1;
    server.clouds[cloud] = cloud === "aws" ? { role_arn: saved["value"], delivery: "always" } : { provider: saved["value"], service_account: saved["service_account"], delivery: "always" };
    await pc(cloud, { state: "saved", saved });
  };
  const sent = (verb: string) => view.named(`cloud_setups.${verb}`).map(({ item }) => item);
  const shows = (cloud: Cloud, ...texts: string[]) => until(() => texts.forEach((text) => expect(part(cloud).textContent).toContain(text)));
  const marks = (cloud: Cloud) => [...part(cloud).querySelectorAll<HTMLElement>("[data-step]")].map(({ dataset }) => `${dataset["step"]}:${dataset["mark"]}`);
  return { ...view, server, part, button, press, pc, save, sent, shows, marks };
}
type World = Awaited<ReturnType<typeof opened>>;
const radiosOf = ({ part }: World, cloud: Cloud) => [...part(cloud).querySelectorAll<HTMLInputElement>('input[type="radio"]')];

describe("始める", () => {
  it("使える本人の PC が 1 台なら、聞かずにその PC で始まる", async () => {
    const at = await opened();
    await until(() => expect(at.button("aws", "自動設定")?.disabled).toBe(false));
    expect(at.part("aws").querySelector("select")).toBeNull();
    await at.press("aws", "自動設定");
    await at.shows("aws", "PC に接続しています", "acme-pc で準備しています");
    expect(at.sent("create")).toEqual([expect.objectContaining({ project_id: PROJECT_ID, cloud: "aws", machine_id: PC.machine_id, portal: null })]);
    // 押していないクラウドの欄には出ない
    expect(at.part("gcp").querySelector('[data-part="cloud-setup"]')).toBeNull();
  });

  it("使える PC が 2 台以上なら選ぶ欄が出て、選んだ PC で始まる。つながっていない PC は並べない", async () => {
    const at = await opened({ machines: [PC, PC2, { ...PC, machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e203", name: "acme-off", state: "offline" }] });
    await until(() => expect(at.button("gcp", "自動設定")?.disabled).toBe(false));
    const select = at.part("gcp").querySelector("select");
    expect([...select!.options].map(({ text }) => text)).toEqual(["acme-pc", "acme-laptop"]);
    choose(select, PC2.machine_id);
    await at.press("gcp", "自動設定");
    await until(() => expect(at.sent("create")).toEqual([expect.objectContaining({ cloud: "gcp", machine_id: PC2.machine_id })]));
    expect(at.sent("create")[0]).not.toHaveProperty("portal");
  });

  it.each([
    ["PC が無い", [], "接続中の PC がありません"],
    ["PC がつながっていない", [{ ...PC, state: "offline" }], "接続中の PC がありません"],
    ["nd ランタイムが古い", [{ ...PC, cloud_setup: false }], "nd ランタイムが古い"],
  ])("%sときは押せず、理由と次にすることと「管理者に頼む」への案内が、ボタンの所に出る", async (_name, machines, reason) => {
    const at = await opened({ machines });
    await at.shows("aws", reason, "使えます", "「管理者に頼む」は、PC が接続されていなくても使えます");
    expect(at.button("aws", "自動設定")?.disabled).toBe(true);
    expect(at.part("aws").querySelector('[data-part="cloud-auto-reason"] a')?.textContent).toBe("PC の設定を開く");
    click(at.button("aws", "管理者に頼む"));
    expect(at.part("aws").querySelector('[data-part="cloud-admin"]')).not.toBeNull();
  });

  it("「自動設定」を押せるのは持ち主だけで、メンバーには準備も読まない", async () => {
    const at = await opened({ role: "member" });
    expect(section(at.host, "cloud-federation").querySelectorAll("button")).toHaveLength(0);
    expect(at.sent("get")).toEqual([]);
  });

  it("トグルが Off なら「自動設定」を出さず、「管理者に頼む」を開いておく", async () => {
    const at = await opened({ isOn: false });
    for (const cloud of ["aws", "gcp"] as const) {
      expect(at.button(cloud, "自動設定")).toBeUndefined();
      expect(at.part(cloud).querySelector('[data-part="cloud-admin"] textarea')).not.toBeNull();
    }
    expect(at.sent("get")).toEqual([]);
  });

  it("設定済みの欄では、「設定し直す」を押すと 2 つのボタンが出る", async () => {
    const at = await opened({ federation: { aws: { role_arn: roleArn("acme-deploy"), delivery: "ask" } } });
    expect([at.button("aws", "自動設定"), at.button("aws", "管理者に頼む")]).toEqual([undefined, undefined]);
    await at.press("aws", "設定し直す");
    const ways = at.part("aws").querySelector('[data-part="cloud-ways"]')!;
    expect([...ways.querySelectorAll("button")].map(({ textContent }) => textContent)).toEqual(["自動設定", "管理者に頼む"]);
  });
});

describe("ログインと対象", () => {
  it("AWS の普通のログインは、URL とコードの欄が出て、貼り付けたコードを暗号化して送り、アカウントを聞かずに確かめへ進む", async () => {
    const at = await opened();
    await at.press("aws", "自動設定");
    await at.shows("aws", "PC に接続しています");
    const key = await createOpeningKey();
    await at.pc("aws", { state: "waiting", url: "https://signin.example.com/authorize", public_key: key.publicKey });
    await at.shows("aws", "https://signin.example.com/authorize", "アカウントは、AWS のページで選びます");
    // 会社のアクセスポータルは、折りたたんで添える
    expect(at.part("aws").querySelector<HTMLDetailsElement>('details[data-part="cloud-portal"]')!.open).toBe(false);
    typeInto([...at.part("aws").querySelectorAll("label")].find(({ textContent }) => textContent === "コード")!.parentElement!.querySelector("input, textarea"), " example-code ");
    await at.press("aws", "次へ");
    await until(() => expect(at.sent("code")).toHaveLength(1));
    const [sent] = at.sent("code");
    expect(JSON.stringify(sent)).not.toContain("example-code");
    expect(await key.open(sent!["sealed"] as never)).toBe("example-code");
    await at.pc("aws", { state: "confirming", url: null, public_key: null, check: checkOf("aws") });
    await at.shows("aws", "内容を確認して実行");
    expect(at.sent("target")).toEqual([]);
  });

  it("会社のアクセスポータルは、始めたログインを取り消して始め直し、照らすコードが出て、選んだアカウントとロールで確かめへ進む", async () => {
    const at = await opened();
    await at.press("aws", "自動設定");
    await at.shows("aws", "PC に接続しています");
    const portal = at.part("aws").querySelector('[data-part="cloud-portal"]')!;
    await at.press("aws", "アクセスポータルでログイン");
    expect(at.sent("cancel")).toEqual([]);
    const [url, region] = [...portal.querySelectorAll("input, textarea")];
    typeInto(url, "https://example.awsapps.com/start");
    typeInto(region, "us-west-2");
    await at.press("aws", "アクセスポータルでログイン");
    await until(() => expect(at.sent("create")).toHaveLength(2));
    expect(at.sent("cancel")).toHaveLength(1);
    expect(at.sent("create")[1]).toMatchObject({ cloud: "aws", machine_id: PC.machine_id, portal: { start_url: "https://example.awsapps.com/start", region: "us-west-2" } });
    await at.shows("aws", "PC に接続しています");
    await at.pc("aws", { state: "waiting", url: "https://example.awsapps.com/start/#/device", user_code: "ABCD-EFGH" });
    await at.shows("aws", "ABCD-EFGH", "https://example.awsapps.com/start/#/device");
    expect(at.part("aws").querySelector("input, textarea")).toBeNull();
    const targets = ["Admin", "Reader"].map((role) => ({ target_id: ACCOUNT, role, name: "acme" }));
    await at.pc("aws", { state: "choosing", url: null, user_code: null, targets });
    await at.shows("aws", "使うアカウントを選ぶ");
    expect(at.button("aws", "次へ")?.disabled).toBe(true);
    choose(at.part("aws").querySelector("select"), "1");
    await at.press("aws", "次へ");
    await until(() => expect(at.sent("target")).toEqual([expect.objectContaining({ target_id: ACCOUNT, role: "Reader" })]));
    await at.pc("aws", { state: "confirming", check: checkOf("aws") });
    await at.shows("aws", "内容を確認して実行");
  });

  it("Google Cloud は、使えるプロジェクトが 2 つ以上あると、1 つを選べる。出していない分があると、件数と次にすることが出る", async () => {
    const targets = ["acme-prod", "acme-data"].map((target_id) => ({ target_id, role: null, name: null }));
    const at = await opened({ setups: [setupOf("gcp", { state: "choosing", targets, remaining_targets: 3 })] });
    await at.shows("gcp", "使うプロジェクトを選ぶ", "acme-prod", "acme-data", "ほかに 3 件ありますが、ここには出せません", "「管理者に頼む」で設定してください");
    choose(at.part("gcp").querySelector("select"), "1");
    await at.press("gcp", "次へ");
    await until(() => expect(at.sent("target")).toEqual([expect.objectContaining({ cloud: "gcp", target_id: "acme-data", role: null })]));
    expect(at.part("gcp").querySelector('[data-part="cloud-portal"]')).toBeNull();
  });
});

describe("実行の前の確かめから保存まで", () => {
  it.each([
    ["aws", ACCOUNT, "ReadOnlyAccess", ["look:done", "provider:done", "role:now", "permission:next", "save:next"], "role", roleArn("acme-new")],
    ["gcp", `${ACCOUNT}（acme-prod）`, "roles/viewer", ["look:done", "services:done", "pool:now", "provider:next", "permission:next", "save:next"], "pool", PROVIDER],
  ] as const)("%s は、対象と付く権限を見せ、押すまで実行を送らない。段を出し、保存した値と「元に戻す」を出す", async (cloud, account, permission, steps, step, value) => {
    const at = await opened({ setups: [setupOf(cloud, { state: "confirming", signed_in_as: "ops@example.com", check: checkOf(cloud) })] });
    await at.shows(cloud, account, permission, "ops@example.com", "保存したデータの中身まで読めるものがあります", "「acme-web」のセッションだけ");
    expect(at.sent("confirm")).toEqual([]);
    await at.press(cloud, "この内容で設定する");
    await until(() => expect(at.sent("confirm")).toEqual([expect.objectContaining({ cloud, revision: 3, candidate: null })]));
    await at.shows(cloud, "設定しています", "このページを閉じても続きます");
    expect(at.marks(cloud)[0]).toBe("look:now");
    await at.pc(cloud, { step });
    await until(() => expect(at.marks(cloud)).toEqual(steps));
    await at.save(cloud);
    await at.shows(cloud, "新しく作成して、クラウドの連携を保存しました", value, "元に戻す");
    await at.press(cloud, "元に戻す");
    await at.shows(cloud, "設定されていません", "元に戻しました");
    expect(at.server.clouds[cloud]).toBeNull();
  });

  it("使えるものが 2 つ以上あると、すべてと今の権限を出し、どれも選ばずに始まり、選ぶまで進めない。結果に今の権限が出る", async () => {
    const admin = candidate(roleArn("acme-admin"), { permissions: ["AdministratorAccess"] });
    const before = { role_arn: roleArn("acme-old") };
    const at = await opened({ federation: { aws: { ...before, delivery: "ask" } }, setups: [setupOf("aws", { state: "confirming", before, check: checkOf("aws", [candidate(roleArn("acme-deploy")), admin]) })] });
    await at.shows("aws", roleArn("acme-deploy"), roleArn("acme-admin"), "ReadOnlyAccess", "AdministratorAccess", "読み取りだけとは限りません");
    expect(radiosOf(at, "aws").map(({ checked }) => checked)).toEqual([false, false]);
    expect(at.button("aws", "この内容で設定する")?.disabled).toBe(true);
    click(radiosOf(at, "aws")[1]);
    await at.press("aws", "この内容で設定する");
    await until(() => expect(at.sent("confirm")).toEqual([expect.objectContaining({ candidate: { value: roleArn("acme-admin"), service_account: null } })]));
    await until(() => expect(at.marks("aws")).toEqual(["look:now", "save:next"]));
    await at.save("aws", { ...admin, hidden: false });
    await at.shows("aws", "既にあるものを使って", "AdministratorAccess", "読み取りだけとは限りません");
    await at.press("aws", "元に戻す");
    await until(() => expect(at.server.clouds.aws).toEqual({ ...before, delivery: "always" }));
  });

  it("使えるプロバイダが 1 つなら、作らないことと今の権限を見せる。読めない範囲があると、確かめと結果の両方に出す", async () => {
    const found = candidate(PROVIDER, { service_account: "deploy@acme-prod.iam.gserviceaccount.com", permissions: ["roles/editor"] });
    const at = await opened({ setups: [setupOf("gcp", { state: "confirming", check: checkOf("gcp", [found], { hidden: true }) })] });
    await at.shows("gcp", "新しくは作成せず", PROVIDER, "roles/editor", "ほかにも権限があるかもしれません");
    await at.press("gcp", "この内容で設定する");
    await until(() => expect(at.sent("confirm")).toEqual([expect.objectContaining({ candidate: { value: PROVIDER, service_account: found.service_account } })]));
    await at.shows("gcp", "設定しています");
    await at.save("gcp", { ...found, hidden: true });
    await at.shows("gcp", "既にあるものを使って", "roles/editor", "ほかにも権限があるかもしれません");
  });
});

// 権限の不足のほかの理由と、次にすること
const REASONS = [
  ["organization", "組織の決まり", "組織のクラウドの管理者"],
  ["login", "ログインの有効期限が切れました", "ログインし直して"],
  ["billing", "課金か API を有効にできない", "課金が有効かを確認"],
  ["other", "準備の途中で止まりました", "「管理者に頼む」を使って"],
  ["expired", "時間内に終わらなかった", "もう一度「自動設定」"],
  ["owner_changed", "オーナーでなくなった", "今のオーナーが"],
  ["project_changed", "チームが変わった", "ページを読み込み直し"],
  ["setting_changed", "ほかで変わった", "今の設定を確認"],
  ["result_mismatch", "確認した内容と違った", "確認し直して"],
] as const;

describe("途中で止まる・開き直す", () => {
  it("権限が足りずに止まると、止まった段と足りない権限と「管理者に頼む」への案内が出る。もう一度押すと最後まで進める", async () => {
    const at = await opened({ setups: [setupOf("aws", { state: "running", check: checkOf("aws"), step: "role" })] });
    await at.shows("aws", "設定しています");
    await at.pc("aws", { state: "failed", problem: "denied", missing_permissions: ["iam:CreateRole", "iam:TagRole"] });
    await at.shows("aws", "権限が足りないため、止まりました", "足りない権限: iam:CreateRole, iam:TagRole", "「管理者に頼む」で準備を頼む");
    expect(at.marks("aws")).toEqual(["look:done", "provider:done", "role:stopped", "permission:next", "save:next"]);
    expect(at.button("aws", "管理者に頼む")?.disabled).toBe(false);
    await at.press("aws", "もう一度自動設定");
    await at.shows("aws", "PC に接続しています");
    await at.pc("aws", { state: "confirming", check: checkOf("aws") });
    await at.press("aws", "この内容で設定する");
    await at.shows("aws", "設定しています");
    await at.save("aws");
    await at.shows("aws", "クラウドの連携を保存しました", roleArn("acme-new"));
  });

  it("足りない権限の名前が分からないときは、分からないと出す", async () => {
    const at = await opened({ setups: [setupOf("gcp", { state: "failed", problem: "denied" })] });
    await at.shows("gcp", "足りない権限の名前は分かりませんでした");
  });

  it.each(REASONS)("%s で止まると、理由と次にすることが、押したクラウドの欄に出て、始め直せる", async (problem, reason, next) => {
    const at = await opened({ setups: [setupOf("aws", { state: "failed", problem })] });
    await at.shows("aws", reason, next);
    expect(at.button("aws", "もう一度自動設定")?.disabled).toBe(false);
    expect(at.part("gcp").textContent).not.toContain(reason);
  });
  it("サーバーが返す失敗の種類を、どれも上のテストで見ている", () => {
    expect(["denied", ...REASONS.map(([problem]) => problem)].sort()).toEqual([...cloudSetupProblem.options].sort());
  });

  it("途中でページを閉じて開き直すと、今の段から続きが出て、読み直し続ける", async () => {
    const at = await opened({ setups: [setupOf("aws", { state: "preparing" })] });
    await at.shows("aws", "ログインの準備をしています");
    const { setups } = at.server;
    unmountAll();
    Object.assign(setups[0]!, { state: "running", step: "permission", check: checkOf("aws") });
    const again = await opened({ setups });
    await again.shows("aws", "設定しています");
    expect(again.marks("aws")).toEqual(["look:done", "provider:done", "role:done", "permission:now", "save:next"]);
    await again.save("aws");
    await again.shows("aws", "クラウドの連携を保存しました");
  });

  it("「キャンセル」を押すと取り消し、始める前に戻る", async () => {
    const at = await opened({ setups: [setupOf("aws", { state: "preparing" })] });
    await at.press("aws", "キャンセル");
    await until(() => expect(at.sent("cancel")).toHaveLength(1));
    await until(() => expect(at.button("aws", "自動設定")?.disabled).toBe(false));
  });
});
