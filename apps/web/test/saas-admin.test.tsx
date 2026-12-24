import { afterEach, describe, expect, it } from "vitest";
import { ja } from "../src/i18n/messages.generated.ts";
import { environmentKey, SaasAdminContext } from "../src/screens/admin/saas-admin.ts";
import { SettingsPlaceContext } from "../src/screens/settings/attention.ts";
import { SettingsFrame } from "../src/screens/settings/settings-frame.tsx";
import { render, unmountAll } from "./support/render.tsx";

// 設定の「SaaS 管理」（R26。#1752）の、一覧の上の環境の種類と、区分のタブを SaaS オーナーにだけ出すこと

afterEach(unmountAll);

const text = (key: string) => key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], ja);

describe("環境の種類", () => {
  it("開発か本番かだけを出し、環境の名前は出さない。種類が設定に無ければ、その旨を出す", () => {
    expect(text(environmentKey("development"))).toBe("この環境: 開発");
    expect(text(environmentKey("production"))).toBe("この環境: 本番");
    expect(text(environmentKey(null))).toBe("この環境: 種類が設定されていません");
  });
});

describe("区分のタブ", () => {
  const tabsOf = (owner: boolean) =>
    [
      ...render(
        <SaasAdminContext value={owner ? { environmentKind: "development", leave: () => {} } : null}>
          <SettingsPlaceContext value={{ attention: [], teamId: "team_a" }}>
            <SettingsFrame tab="me" items={[]} />
          </SettingsPlaceContext>
        </SaasAdminContext>,
        {},
        "/me",
      ).host.querySelectorAll("[data-tab]"),
    ].map((a) => [a.getAttribute("data-tab"), a.getAttribute("href")]);

  it("SaaS オーナーには 6 つ目に「SaaS 管理」（/admin）を出し、ほかの人には出さない", () => {
    expect(tabsOf(true).at(-1)).toEqual(["saas", "/admin"]);
    expect(tabsOf(false).map(([tab]) => tab)).toEqual(["me", "machines", "projects", "team", "ndf"]);
  });
});
