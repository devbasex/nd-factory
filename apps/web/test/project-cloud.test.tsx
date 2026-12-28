import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Role } from "../src/app/operations.ts";
import { buttonNamed, click, typeInto, unmountAll } from "./support/render.tsx";
import { choose, dialogButton, handlerOf, LOST, net, PROJECT, PROJECT_ID, resetBrowser, type Row, rowsReady, section, settingsScreen, TEAM_A, TEAM_B, until } from "./support/project-settings-world.tsx";

// プロジェクトの設定の項目「クラウドの連携」

beforeEach(resetBrowser);
afterEach(unmountAll);

describe("クラウドの連携（#1019）", () => {
  const ROLE = "arn:aws:iam::123456789012:role/acme-deploy";
  const PROVIDER = "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory";
  const EMPTY = { issuer: "https://api.example.com/oidc/cloud", subject: `${TEAM_A}:${PROJECT_ID}`, aws: null, gcp: null };
  const AWS = { ...EMPTY, aws: { role_arn: ROLE, delivery: "ask" } };
  const withFederation = (cloud_federation: unknown) => handlerOf({ "projects.get": () => ({ ok: true, item: { ...PROJECT, cloud_federation } }) });
  const part = (host: HTMLElement, cloud: "aws" | "gcp") => section(host, "cloud-federation").querySelector<HTMLElement>(`[data-cloud="${cloud}"]`)!;
  const field = (host: HTMLElement, cloud: "aws" | "gcp", k = 0) => part(host, cloud).querySelectorAll<HTMLInputElement>("input")[k]!;
  async function opened(federation: unknown, role: Role = "owner") {
    const view = settingsScreen(withFederation(federation), { role });
    await rowsReady(view.host);
    return { ...view, updates: () => view.named("cloud_federations.update").map((c) => c.item) };
  }

  it("連携を使わない設置では、節を出さない", async () => {
    const { host } = await opened(null);
    expect(section(host, "cloud-federation")).toBeNull();
  });

  it("持ち主が AWS のロールを決める。形の違う値は送らずに、欄の下に理由を出す", async () => {
    const { host, updates } = await opened(EMPTY);
    for (const text of ["", "acme-deploy"]) {
      typeInto(field(host, "aws"), text);
      click(buttonNamed(part(host, "aws"), "保存"));
      expect(part(host, "aws").querySelector(".nd-error")?.textContent).toContain("ロールの ARN");
    }
    expect(updates()).toEqual([]);
    typeInto(field(host, "aws"), ` ${ROLE} `);
    choose(part(host, "aws").querySelector("select"), "ask");
    click(buttonNamed(part(host, "aws"), "保存"));
    await until(() => expect(updates()).toEqual([{ project_id: PROJECT_ID, version: PROJECT["version"], cloud: "aws", role_arn: ROLE, delivery: "ask" }]));
  });

  it("Google Cloud のサービスアカウントは省ける", async () => {
    const { host, updates } = await opened(EMPTY);
    typeInto(field(host, "gcp"), PROVIDER);
    click(buttonNamed(part(host, "gcp"), "保存"));
    await until(() => expect(updates()).toEqual([expect.objectContaining({ cloud: "gcp", provider: PROVIDER, service_account: null, delivery: "always" })]));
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

  it("まだ設定していないクラウドは準備の手順を開いておき、設定したクラウドは閉じておく（#1545）", async () => {
    const { host } = await opened(AWS);
    expect(buttonNamed(part(host, "aws"), "クラウド側の準備の手順")?.getAttribute("aria-expanded")).toBe("false");
    expect(part(host, "aws").querySelector('[data-part="cloud-guide"]')).toBeNull();
    expect(buttonNamed(part(host, "gcp"), "クラウド側の準備の手順")?.getAttribute("aria-expanded")).toBe("true");
    expect(part(host, "gcp").querySelector('[data-part="cloud-guide"]')).not.toBeNull();
  });

  it("手順のコマンドに、発行者の URL とこのプロジェクトの sub を埋める", async () => {
    const { host } = await opened(EMPTY);
    for (const cloud of ["aws", "gcp"] as const) {
      const commands = part(host, cloud).querySelector('[data-part="cloud-guide"]')!.textContent;
      expect(commands).toContain(EMPTY.issuer);
      expect(commands).toContain(EMPTY.subject);
    }
    // 信頼ポリシーは、発行者の URL から https:// を除いた名前で、対象者と sub の両方を条件にする
    const trust = [...part(host, "aws").querySelectorAll("pre")].map((pre) => /<<'EOF'\n([\s\S]*)\nEOF\n/.exec(pre.textContent)?.[1]).find((text) => text !== undefined);
    expect((JSON.parse(trust!) as { Statement: { Condition: unknown }[] }).Statement[0]!.Condition).toEqual({
      StringEquals: { "api.example.com/oidc/cloud:aud": "sts.amazonaws.com", "api.example.com/oidc/cloud:sub": EMPTY.subject },
    });
  });

  it("Google Cloud の手順は、要る API を有効にするコマンドから始まる（#1434）", async () => {
    const { host } = await opened(EMPTY);
    const first = part(host, "gcp").querySelector('[data-part="cloud-guide"] pre')!.textContent;
    expect(first).toMatch(/^gcloud services enable /);
    for (const api of ["iam", "sts", "iamcredentials", "cloudresourcemanager"]) expect(first).toContain(` ${api}.googleapis.com`);
  });

  it("メンバーには値だけを出す", async () => {
    const { host } = await opened(AWS, "member");
    expect(part(host, "aws").textContent).toContain(ROLE);
    expect(part(host, "gcp").textContent).toContain("設定されていません");
    expect(section(host, "cloud-federation").querySelectorAll("button, input, select")).toHaveLength(0);
  });
});

describe("クラウドの連携の保存と「元に戻す」（#2449）", () => {
  const role = (name: string) => `arn:aws:iam::123456789012:role/${name}`;
  const GCP = { provider: "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory", service_account: "deploy@acme-project.iam.gserviceaccount.com", delivery: "ask" };
  const AWS = { role_arn: role("acme-deploy"), delivery: "ask" };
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
        "projects.get": () => ({ ok: true, item: { ...PROJECT, version: state.version, shared_document_repository: state.place, cloud_federation: { issuer: "https://api.example.com/oidc/cloud", subject: "acme", aws: state.aws, gcp: state.gcp } } }),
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
      field: (cloud: "aws" | "gcp", k = 0) => part(cloud).querySelectorAll<HTMLInputElement>("input")[k]!,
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
    typeInto(page.field("aws"), role("acme-admin"));
    page.press("aws", "保存");
    await page.settled("aws", "クラウドの連携を保存しました");
    expect(page.result("aws")!.querySelector('[role="status"]')).not.toBeNull();
    expect(page.result("gcp")).toBeNull();
    expect(page.host.querySelector('[data-item="cloud-federation"] [data-part="below"]')).toBeNull();
    page.press("aws", "元に戻す");
    await page.settled("aws", "元に戻しました");
    expect(page.sent().map(({ version, role_arn, delivery }) => [version, role_arn, delivery])).toEqual([[1, role("acme-admin"), "ask"], [2, role("acme-deploy"), "ask"]]);
    expect(page.field("aws").value).toBe(role("acme-deploy"));
    expect(buttonNamed(page.part("aws"), "元に戻す")).toBeUndefined();
  });

  it("初めての保存を元に戻すと、設定の無い状態に戻る", async () => {
    const page = await opened();
    typeInto(page.field("aws"), role("acme-deploy"));
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    page.press("aws", "元に戻す");
    await page.settled("aws", "元に戻しました");
    expect(page.state.aws).toBeNull();
    expect(page.field("aws").value).toBe("");
  });

  it("削除を元に戻すと、どの欄も前の値に戻る。フォーカスは、残る「保存」にある", async () => {
    const page = await opened({ gcp: GCP });
    page.press("gcp", "設定を削除");
    await page.settled("gcp", "設定を削除しました");
    expect(page.state.gcp).toBeNull();
    expect(page.field("gcp").value).toBe("");
    expect(document.activeElement).toBe(buttonNamed(page.part("gcp"), "保存"));
    page.press("gcp", "元に戻す");
    await page.settled("gcp", "元に戻しました");
    expect(page.state.gcp).toEqual(GCP);
    expect([page.field("gcp").value, page.field("gcp", 1).value]).toEqual([GCP.provider, GCP.service_account]);
    expect(document.activeElement).toBe(buttonNamed(page.part("gcp"), "保存"));
  });

  it.each([
    ["保存", (page: Awaited<ReturnType<typeof opened>>) => (typeInto(page.field("aws"), role("acme-admin")), page.press("aws", "保存"))],
    ["削除", (page: Awaited<ReturnType<typeof opened>>) => page.press("aws", "設定を削除")],
  ])("%sの後にほかで先に変わったら、「元に戻す」は送り直さずに今の状態を出す", async (_label, change) => {
    const page = await opened({ aws: AWS });
    change(page);
    await page.settled("aws", "しました");
    page.other({ aws: { role_arn: role("acme-other"), delivery: "always" } });
    page.press("aws", "元に戻す");
    await page.settled("aws", "ほかの端末か人が先に変更しました");
    expect(page.sent()).toHaveLength(2);
    expect(page.state.aws!["role_arn"]).toBe(role("acme-other"));
    expect(page.field("aws").value).toBe(role("acme-other"));
    expect([buttonNamed(page.part("aws"), "元に戻す"), buttonNamed(page.part("aws"), "もう一度")]).toEqual([undefined, undefined]);
  });

  it("保存がほかの変更と重なったら、入力を残して今の設定を並べる。もう一度「保存」を押すと、今の版で送る", async () => {
    const page = await opened({ aws: AWS });
    typeInto(page.field("aws"), role("acme-admin"));
    page.other({ aws: { role_arn: role("acme-other"), delivery: "always" } });
    page.press("aws", "保存");
    await page.settled("aws", "ほかの端末か人が先に変更しました");
    expect(page.field("aws").value).toBe(role("acme-admin"));
    expect(page.part("aws").querySelector('[data-part="cloud-current"]')?.textContent).toContain(role("acme-other"));
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    expect(page.sent().map(({ version }) => version)).toEqual([1, 2]);
    expect(page.part("aws").querySelector('[data-part="cloud-current"]')).toBeNull();
  });

  it("一方のクラウドを保存・削除しても、もう一方の書きかけを残す", async () => {
    const page = await opened({ aws: AWS });
    typeInto(page.field("gcp"), "//iam.googleapis.com/projects/1");
    choose(page.part("gcp").querySelector("select"), "ask");
    typeInto(page.field("aws"), role("acme-admin"));
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    page.press("aws", "設定を削除");
    await page.settled("aws", "削除しました");
    expect(page.field("gcp").value).toBe("//iam.googleapis.com/projects/1");
    expect(page.part("gcp").querySelector("select")!.value).toBe("ask");
  });

  it("結果が分からなければ読み直して確かめ、届いていれば保存した結果と「元に戻す」を出す", async () => {
    const page = await opened();
    page.answers.push((apply) => (apply(), LOST));
    typeInto(page.field("aws"), role("acme-deploy"));
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    expect(page.sent()).toHaveLength(1);
    page.press("aws", "元に戻す");
    await page.settled("aws", "元に戻しました");
    expect(page.sent()[1]).toMatchObject({ version: 2, role_arn: null });
  });

  it("「元に戻す」が失敗したら、「もう一度」で同じ値へ戻せる", async () => {
    const page = await opened({ aws: AWS });
    typeInto(page.field("aws"), role("acme-admin"));
    page.press("aws", "保存");
    await page.settled("aws", "保存しました");
    page.answers.push(() => ({ ok: false, status: 403, reason: "role_insufficient" }));
    page.press("aws", "元に戻す");
    await page.settled("aws", "保存できませんでした");
    expect(page.field("aws").value).toBe(role("acme-admin"));
    page.press("aws", "もう一度");
    await page.settled("aws", "元に戻しました");
    expect(page.state.aws!["role_arn"]).toBe(role("acme-deploy"));
  });

  it("共有文書の置き場を変えたら、クラウドの連携の結果と「元に戻す」を消す。送っている間は、クラウドの連携を変えられない", async () => {
    const page = await opened({ aws: AWS });
    page.press("aws", "設定を削除");
    await page.settled("aws", "削除しました");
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
    typeInto(page.field("aws"), role("acme"));
    expect(buttonNamed(page.part("aws"), "元に戻す")!.disabled).toBe(true);
    net.online = true;
    click(page.host.querySelector('[data-item="cloud-federation"] .nd-settings-head'));
    expect(page.result("aws")).toBeNull();
  });
});
