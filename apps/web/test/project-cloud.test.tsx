import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Role } from "../src/app/operations.ts";
import { buttonNamed, click, typeInto, unmountAll } from "./support/render.tsx";
import { choose, dialogButton, handlerOf, PROJECT, PROJECT_ID, resetBrowser, rowsReady, section, settingsScreen, TEAM_A, TEAM_B, until } from "./support/project-settings-world.tsx";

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
