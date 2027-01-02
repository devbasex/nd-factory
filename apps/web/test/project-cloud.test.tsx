import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupResultText } from "../../../packages/contracts/test/fixtures/cloud-setup-result.ts";
import type { Role } from "../src/app/operations.ts";
import { buttonNamed, click, typeInto, unmountAll } from "./support/render.tsx";
import { choose, dialogButton, handlerOf, LOST, net, PROJECT, PROJECT_ID, resetBrowser, type Row, rowsReady, section, settingsScreen, TEAM_A, TEAM_B, until } from "./support/project-settings-world.tsx";

// プロジェクトの設定の項目「クラウドの連携」

beforeEach(resetBrowser);
afterEach(unmountAll);

const ACCOUNT = "123456789012";
const TRUST = { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM_A}:${PROJECT_ID}` };
const roleArn = (name: string) => `arn:aws:iam::${ACCOUNT}:role/${name}`;
const PROVIDER = `//iam.googleapis.com/projects/${ACCOUNT}/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory`;
type Result = Parameters<typeof setupResultText>[0];
const awsResult = (more: Partial<Result> = {}) => setupResultText({ cloud: "aws", ...TRUST, account: { number: ACCOUNT, id: null }, candidates: [{ value: roleArn("acme-deploy"), permissions: ["ReadOnlyAccess"] }], ...more });
const gcpResult = (more: Partial<Result> = {}) => setupResultText({ cloud: "gcp", ...TRUST, account: { number: ACCOUNT, id: "acme-prod" }, candidates: [{ value: PROVIDER, permissions: ["roles/viewer"] }], ...more });

describe("クラウドの連携（#1019・#4167）", () => {
  const EMPTY = { ...TRUST, aws: null, gcp: null };
  const AWS = { ...EMPTY, aws: { role_arn: roleArn("acme-deploy"), delivery: "ask" } };
  const withFederation = (cloud_federation: unknown, name: string) => handlerOf({ "projects.get": () => ({ ok: true, item: { ...PROJECT, name, cloud_federation } }) });
  const part = (host: HTMLElement, cloud: "aws" | "gcp") => section(host, "cloud-federation").querySelector<HTMLElement>(`[data-cloud="${cloud}"]`)!;
  const paste = (host: HTMLElement, cloud: "aws" | "gcp", text: string) => typeInto(part(host, cloud).querySelector("textarea"), text);
  const saveOf = (host: HTMLElement, cloud: "aws" | "gcp") => buttonNamed(part(host, cloud), "保存")!;
  async function opened(federation: unknown, role: Role = "owner", name = "acme-web") {
    const view = settingsScreen(withFederation(federation, name), { role });
    await rowsReady(view.host);
    return { ...view, updates: () => view.named("cloud_federations.update").map((c) => c.item) };
  }

  it("連携を使わない設置では、節を出さない", async () => {
    const { host } = await opened(null);
    expect(section(host, "cloud-federation")).toBeNull();
  });

  it.each([
    ["aws", "https://console.aws.amazon.com/cloudshell/home", "ReadOnlyAccess", "ロール"],
    ["gcp", "https://console.cloud.google.com/?cloudshell=true", "roles/viewer", "プロバイダ"],
  ] as const)("コピー 1 回で、頼む文と 1 つのスクリプトが入り、書き換える所が無い（%s）", async (cloud, shell, permission, made) => {
    const writeText = vi.fn((_text: string) => Promise.resolve());
    vi.stubGlobal("navigator", Object.assign(Object.create(navigator) as Navigator, { clipboard: { writeText } }));
    const { host } = await opened(EMPTY, "owner", "acme\nND_FACTORY_SETUP\nweb");
    click(buttonNamed(part(host, cloud), "依頼文をコピー"));
    await until(() => expect(part(host, cloud).querySelector('[data-part="copy-result"]')).not.toBeNull());
    const text = writeText.mock.calls[0]![0];
    const [request = "", script = "", ...rest] = text.split(/^(?=bash -s <<'ND_FACTORY_SETUP'$)|(?<=^ND_FACTORY_SETUP$)/m);
    expect(rest).toHaveLength(1);
    expect(script).toContain(`issuer='${TRUST.issuer}'`);
    expect(script).toContain(`subject='${TRUST.subject}'`);
    expect(request).toContain(shell);
    // 作るものと付ける権限は、頼む文とスクリプトの頭の両方にある
    for (const block of [request, script.split("\n").filter((line) => line.startsWith("# ")).join("\n")]) {
      expect(block).toContain("作成するもの");
      expect(block).toContain(made);
      expect(block).toContain(permission);
    }
    expect(text).not.toMatch(/<[A-Z_]+>/);
    // 対話のシェルが読み替える文字が無い
    expect(script).not.toMatch(/[!\t]/);
  });

  it("返ってきた文字を貼り付けると、対象の番号と今の権限を見せてから、そのまま保存できる", async () => {
    const { host, updates } = await opened(EMPTY);
    expect(saveOf(host, "aws").disabled).toBe(true);
    paste(host, "aws", `終わりました。\n> ${awsResult().replace(/.{50}/g, "$&\n> ")}\nよろしくお願いします。`);
    const check = part(host, "aws").querySelector('[data-part="cloud-result"]')!;
    for (const text of [ACCOUNT, roleArn("acme-deploy"), "ReadOnlyAccess"]) expect(check.textContent).toContain(text);
    expect(check.querySelector('[data-part="cloud-strong"], [data-part="cloud-hidden"]')).toBeNull();
    expect(updates()).toEqual([]);
    click(saveOf(host, "aws"));
    await until(() => expect(updates()).toEqual([{ project_id: PROJECT_ID, version: PROJECT["version"], cloud: "aws", role_arn: roleArn("acme-deploy"), delivery: "always" }]));
  });

  it("Google Cloud は、サービスアカウントも一緒に保存する。強い権限と、読めない範囲があることを伝える", async () => {
    const { host, updates } = await opened(EMPTY);
    const service_account = "deploy@acme-prod.iam.gserviceaccount.com";
    paste(host, "gcp", gcpResult({ candidates: [{ value: PROVIDER, service_account, permissions: ["roles/editor"] }], hidden: true }));
    const check = part(host, "gcp").querySelector('[data-part="cloud-result"]')!;
    for (const text of [`${ACCOUNT}（acme-prod）`, service_account, "roles/editor"]) expect(check.textContent).toContain(text);
    expect(check.querySelector('[data-part="cloud-strong"]')).not.toBeNull();
    expect(check.querySelector('[data-part="cloud-hidden"]')!.textContent).toContain("ほかにも権限があるかもしれません");
    click(saveOf(host, "gcp"));
    await until(() => expect(updates()).toEqual([expect.objectContaining({ cloud: "gcp", provider: PROVIDER, service_account, delivery: "always" })]));
  });

  it("使えるものが 2 つ以上なら、すべてと今の権限を出し、1 つを選ぶまで保存できない", async () => {
    const { host, updates } = await opened(EMPTY);
    paste(host, "aws", awsResult({ candidates: [{ value: roleArn("acme-deploy"), permissions: ["ReadOnlyAccess"] }, { value: roleArn("acme-admin"), permissions: ["AdministratorAccess", "inline:extra"] }] }));
    const radios = [...part(host, "aws").querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map(({ checked }) => checked)).toEqual([false, false]);
    expect(part(host, "aws").textContent).toContain("AdministratorAccess, 独自のポリシー（extra）");
    expect(saveOf(host, "aws").disabled).toBe(true);
    click(radios[1]);
    click(saveOf(host, "aws"));
    await until(() => expect(updates()).toEqual([expect.objectContaining({ role_arn: roleArn("acme-admin") })]));
  });

  it.each([
    ["別のプロジェクト", awsResult({ subject: `${TEAM_B}:${PROJECT_ID}` })],
    ["別のクラウド", gcpResult()],
    ["欠けている", awsResult().slice(0, -6)],
    ["見つかりません", "終わりました"],
  ])("読めない文字は、保存せずに理由を出す（%s）", async (reason, text) => {
    const { host, updates } = await opened(EMPTY);
    paste(host, "aws", text);
    expect(part(host, "aws").querySelector(".nd-error")?.textContent).toContain(reason);
    click(saveOf(host, "aws"));
    expect(saveOf(host, "aws").disabled).toBe(true);
    expect(updates()).toEqual([]);
  });

  it("設定済みのクラウドは、値を見せて「管理者に頼む」を閉じておく。値を直に入れる欄は無い", async () => {
    const { host } = await opened(AWS);
    expect(part(host, "aws").textContent).toContain(roleArn("acme-deploy"));
    expect(part(host, "aws").querySelectorAll("input, textarea")).toHaveLength(0);
    expect(buttonNamed(part(host, "aws"), "管理者に頼んで設定し直す")?.getAttribute("aria-expanded")).toBe("false");
    expect(buttonNamed(part(host, "gcp"), "管理者に頼む")?.getAttribute("aria-expanded")).toBe("true");
    expect([...part(host, "gcp").querySelectorAll("input, textarea")].map(({ tagName }) => tagName)).toEqual(["TEXTAREA"]);
  });

  it("渡すときは、選ぶとすぐ保存する", async () => {
    const { host, updates } = await opened(AWS);
    choose(part(host, "aws").querySelector("select"), "always");
    await until(() => expect(updates()).toEqual([expect.objectContaining({ role_arn: roleArn("acme-deploy"), delivery: "always" })]));
  });

  it("決めたクラウドだけを削除でき、移管の確認で引き継がれないと伝える", async () => {
    const { host, updates } = await opened(AWS);
    expect(buttonNamed(part(host, "gcp"), "設定を削除")).toBeUndefined();
    choose(section(host, "assignment").querySelector("select"), TEAM_B);
    click(buttonNamed(section(host, "assignment"), "移管"));
    expect(host.querySelector('[role="dialog"] [data-part="lost-cloud"]')).not.toBeNull();
    click(dialogButton(host, "キャンセル"));
    click(buttonNamed(part(host, "aws"), "設定を削除"));
    await until(() => expect(updates()).toEqual([expect.objectContaining({ cloud: "aws", role_arn: null })]));
  });

  it("メンバーには値だけを出す", async () => {
    const { host } = await opened(AWS, "member");
    expect(part(host, "aws").textContent).toContain(roleArn("acme-deploy"));
    expect(part(host, "gcp").textContent).toContain("設定されていません");
    expect(section(host, "cloud-federation").querySelectorAll("button, input, select, textarea")).toHaveLength(0);
  });
});

describe("クラウドの連携の保存と「元に戻す」（#2449）", () => {
  const GCP = { provider: PROVIDER, service_account: "deploy@acme-project.iam.gserviceaccount.com", delivery: "ask" };
  const AWS = { role_arn: roleArn("acme-deploy"), delivery: "ask" };
  type Clouds = { aws: Row | null; gcp: Row | null };

  /** 版を照らして、送ったクラウドだけを変える作り物のサーバー。answers は、変更の応答を順に決める（尽きたら成功） */
  async function opened(first: Partial<Clouds> = {}) {
    const state = { version: 1, place: "acme/reports", aws: null, gcp: null, ...first } as Clouds & { version: number; place: unknown };
    const answers: ((apply: () => void) => unknown)[] = [];
    const update = ({ project_id, version, cloud, ...values }: Row) => {
      const apply = () => {
        const kept = (cloud === "aws" ? values["role_arn"] : values["provider"]) !== null;
        Object.assign(state, { [cloud as string]: kept ? values : null, version: state.version + 1 });
      };
      const answer = answers.shift();
      if (answer !== undefined) return answer(apply);
      if (version !== state.version) return { ok: false, status: 409, reason: "version_mismatch" };
      apply();
      return { ok: true, item: { project_id, version: state.version } };
    };
    const view = settingsScreen(
      handlerOf({
        "projects.get": () => ({ ok: true, item: { ...PROJECT, version: state.version, shared_document_repository: state.place, cloud_federation: { ...TRUST, aws: state.aws, gcp: state.gcp } } }),
        "cloud_federations.update": update,
        "shared_document_places.update": ({ project_id, version, github_repo }) => {
          if (version !== state.version) return { ok: false, status: 409, reason: "version_mismatch" };
          Object.assign(state, { place: github_repo, version: state.version + 1 });
          return { ok: true, item: { project_id, version: state.version } };
        },
      }),
      { at: `/p/${PROJECT_ID}/settings?item=cloud-federation` },
    );
    await rowsReady(view.host);
    const part = (cloud: "aws" | "gcp") => section(view.host, "cloud-federation").querySelector<HTMLElement>(`[data-cloud="${cloud}"]`)!;
    const press = (cloud: "aws" | "gcp", name: string) => click(buttonNamed(part(cloud), name));
    return {
      host: view.host,
      state,
      answers,
      part,
      press,
      /** 「管理者に頼む」を開いて、AWS のロールの結果を貼り付ける */
      paste: (name: string) => {
        if (part("aws").querySelector("textarea") === null) press("aws", "管理者に頼");
        typeInto(part("aws").querySelector("textarea"), awsResult({ candidates: [{ value: roleArn(name) }] }));
      },
      shown: (cloud: "aws" | "gcp") => part(cloud).querySelector("dl")?.textContent ?? "",
      below: (item: string) => view.host.querySelector(`[data-item="${item}"] [data-part="below"]`),
      result: (cloud: "aws" | "gcp") => part(cloud).querySelector("[data-save-result]"),
      sent: () => view.named("cloud_federations.update").map(({ item }) => item),
      /** 結果が出るまで待つ */
      settled: (cloud: "aws" | "gcp", text: string) => until(() => expect(part(cloud).querySelector("[data-save-result]")?.textContent).toContain(text)),
      other: (change: Partial<Clouds>) => Object.assign(state, change, { version: state.version + 1 }),
    };
  }

  it("保存の結果をそのクラウドの欄の下にだけ出し、「元に戻す」は前の値を、保存した後の版で送る", async () => {
    const page = await opened({ aws: AWS });
    page.paste("acme-admin");
    page.press("aws", "保存");
    await page.settled("aws", "クラウドの連携を保存しました");
    expect(page.result("aws")!.querySelector('[role="status"]')).not.toBeNull();
    expect(page.result("gcp")).toBeNull();
    expect(page.host.querySelector('[data-item="cloud-federation"] [data-part="below"]')).toBeNull();
    page.press("aws", "元に戻す");
    await page.settled("aws", "元に戻しました");
    expect(page.sent().map(({ version, role_arn, delivery }) => [version, role_arn, delivery])).toEqual([[1, roleArn("acme-admin"), "ask"], [2, roleArn("acme-deploy"), "ask"]]);
    expect(page.shown("aws")).toContain(roleArn("acme-deploy"));
    expect(buttonNamed(page.part("aws"), "元に戻す")).toBeUndefined();
  });

  it("初めての保存を元に戻すと、設定の無い状態に戻る", async () => {
    const page = await opened();
    page.paste("acme-deploy");
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    page.press("aws", "元に戻す");
    await page.settled("aws", "元に戻しました");
    expect(page.state.aws).toBeNull();
    expect(page.part("aws").textContent).toContain("設定されていません");
  });

  it("削除を元に戻すと、どの値も元に戻る。フォーカスは、残る「管理者に頼む」にある", async () => {
    const page = await opened({ gcp: GCP });
    page.press("gcp", "設定を削除");
    await page.settled("gcp", "設定を削除しました");
    expect(page.state.gcp).toBeNull();
    expect(page.part("gcp").textContent).toContain("設定されていません");
    expect(document.activeElement).toBe(buttonNamed(page.part("gcp"), "管理者に頼"));
    page.press("gcp", "元に戻す");
    await page.settled("gcp", "元に戻しました");
    expect(page.state.gcp).toEqual(GCP);
    for (const text of [GCP.provider, GCP.service_account]) expect(page.shown("gcp")).toContain(text);
    expect(document.activeElement).toBe(buttonNamed(page.part("gcp"), "管理者に頼"));
  });

  it.each([
    ["保存", (page: Awaited<ReturnType<typeof opened>>) => (page.paste("acme-admin"), page.press("aws", "保存"))],
    ["削除", (page: Awaited<ReturnType<typeof opened>>) => page.press("aws", "設定を削除")],
  ])("%sの後にほかで先に変わったら、「元に戻す」は送り直さずに今の状態を出す", async (_label, change) => {
    const page = await opened({ aws: AWS });
    change(page);
    await page.settled("aws", "しました");
    page.other({ aws: { role_arn: roleArn("acme-other"), delivery: "always" } });
    page.press("aws", "元に戻す");
    await page.settled("aws", "ほかの端末か人が先に変更しました");
    expect(page.sent()).toHaveLength(2);
    expect(page.state.aws!["role_arn"]).toBe(roleArn("acme-other"));
    expect(page.shown("aws")).toContain(roleArn("acme-other"));
    expect([buttonNamed(page.part("aws"), "元に戻す"), buttonNamed(page.part("aws"), "もう一度")]).toEqual([undefined, undefined]);
  });

  it("保存がほかの変更と重なったら、貼り付けた文字を残して今の設定を出す。もう一度「保存」を押すと、今の版で送る", async () => {
    const page = await opened({ aws: AWS });
    page.paste("acme-admin");
    page.other({ aws: { role_arn: roleArn("acme-other"), delivery: "always" } });
    page.press("aws", "保存");
    await page.settled("aws", "ほかの端末か人が先に変更しました");
    expect(page.shown("aws")).toContain(roleArn("acme-other"));
    expect(page.part("aws").querySelector('[data-part="cloud-result"]')!.textContent).toContain(roleArn("acme-admin"));
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    expect(page.sent().map(({ version }) => version)).toEqual([1, 2]);
    expect(page.part("aws").querySelector('[data-part="cloud-admin"]')).toBeNull();
  });

  it("一方のクラウドを保存・削除しても、もう一方に貼り付けた文字を残す", async () => {
    const page = await opened({ aws: AWS });
    typeInto(page.part("gcp").querySelector("textarea"), gcpResult());
    page.paste("acme-admin");
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    page.press("aws", "設定を削除");
    await page.settled("aws", "削除しました");
    expect(page.part("gcp").querySelector("textarea")!.value).toBe(gcpResult());
  });

  it("結果が分からなければ読み直して確かめ、届いていれば保存した結果と「元に戻す」を出す", async () => {
    const page = await opened();
    page.answers.push((apply) => (apply(), LOST));
    page.paste("acme-deploy");
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    expect(page.sent()).toHaveLength(1);
    page.press("aws", "元に戻す");
    await page.settled("aws", "元に戻しました");
    expect(page.sent()[1]).toMatchObject({ version: 2, role_arn: null });
  });

  it("「元に戻す」が失敗したら、「もう一度」で同じ値へ戻せる", async () => {
    const page = await opened({ aws: AWS });
    page.paste("acme-admin");
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    page.answers.push(() => ({ ok: false, status: 403, reason: "role_insufficient" }));
    page.press("aws", "元に戻す");
    await page.settled("aws", "保存できませんでした");
    expect(page.shown("aws")).toContain(roleArn("acme-admin"));
    page.press("aws", "もう一度");
    await page.settled("aws", "元に戻しました");
    expect(page.state.aws!["role_arn"]).toBe(roleArn("acme-deploy"));
  });

  it("共有文書の置き場を変えたら、クラウドの連携の結果と「元に戻す」を消す。送っている間は、クラウドの連携を変えられない", async () => {
    const page = await opened({ aws: AWS });
    page.press("aws", "設定を削除");
    await page.settled("aws", "削除しました");
    page.paste("acme-deploy");
    click(buttonNamed(section(page.host, "shared-documents"), "設定を削除"));
    expect(buttonNamed(page.part("aws"), "保存")!.disabled).toBe(true);
    await until(() => expect(page.below("shared-documents")?.textContent).toContain("元に戻す"));
    expect(page.result("aws")).toBeNull();
    expect(buttonNamed(page.part("aws"), "保存")!.disabled).toBe(false);
  });

  it("クラウドの連携を変えたら、共有文書の置き場の結果と「元に戻す」を消し、進んだ版で送る", async () => {
    const page = await opened({ aws: AWS });
    click(buttonNamed(section(page.host, "shared-documents"), "設定を削除"));
    await until(() => expect(page.below("shared-documents")?.textContent).toContain("元に戻す"));
    page.press("aws", "設定を削除");
    await page.settled("aws", "削除しました");
    expect(page.below("shared-documents")).toBeNull();
    expect(page.sent()).toEqual([expect.objectContaining({ version: 2 })]);
  });

  it("項目を閉じると結果が消え、つながらない間は「元に戻す」を押せない", async () => {
    const page = await opened({ aws: AWS });
    page.press("aws", "設定を削除");
    await page.settled("aws", "削除しました");
    net.online = false;
    page.press("aws", "管理者に頼む");
    expect(buttonNamed(page.part("aws"), "元に戻す")!.disabled).toBe(true);
    net.online = true;
    click(page.host.querySelector('[data-item="cloud-federation"] .nd-settings-head'));
    expect(page.result("aws")).toBeNull();
  });
});
