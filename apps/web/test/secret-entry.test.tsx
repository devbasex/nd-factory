import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { keptDrafts } from "../src/screens/local/kept-draft.ts";
import { SettingPlans } from "../src/screens/local/setting-plans.tsx";
import { registeredTool } from "../src/screens/secret-parts.tsx";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";
import { installLocks } from "./support/signout-env.ts";

// シークレットの入力のカード（#2184。docs/nd-factory/mission-scenarios.md の「シークレットの入力のカード」と「守り」）。値は作り物

type Row = Record<string, unknown>;
const VALUE = "example-secret-value-2184";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const PLAN = "spl_01935b4e-7c2a-7d10-8f3e-00000000f601";
const SECRET = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
const NPM = { kind: "secret_entry", place: { holder: "user", project_ids: [PROJECT] }, name: "NPM_TOKEN", secret_kind: "env", delivery: "ask", tool: "npm" };
// 案に用途が無ければ、登録のページと同じ、ツールの一覧の文が入る
const PURPOSE = registeredTool("npm")!.description.ja;
const FRAME: FrameState = { projectNames: new Map([[PROJECT, "acme-web"]]), projectTeams: new Map(), teams: [], role: () => "owner" };
const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const entry = (change: Row, state = "open"): Row => ({ change, before: {}, names: { team: null, project: null, machine: null }, state });
const registered = (over: Row = {}): Row => ({ secret_id: SECRET, name: "NPM_TOKEN", kind: "env", has_value: true, version: 3, ...over });

type Options = { changes?: Row[]; on?: boolean; secrets?: Row[]; create?: () => unknown };
async function open({ changes = [entry(NPM)], on = true, secrets = [], create = () => ({ ok: true, item: registered() }) }: Options = {}) {
  const world = { changes, secrets };
  const { client, calls } = clientOf({
    "setting_plans.list": () => list([{ plan_id: PLAN, machine_id: "mch_example", session_id: "ses_example", direct: false, changes: world.changes, created_at: "2026-01-02T23:59:00.000Z", expires_at: "2026-01-03T23:59:00.000Z" }]),
    "secrets.list": () => list(world.secrets),
    "secrets.create": create,
    "secrets.update": () => ({ ok: true, item: registered({ version: 4 }) }),
    "setting_plans.apply": (item) => {
      world.changes = world.changes.map((one, index) => (index === item["index"] ? { ...one, state: "applied" } : one));
      return { ok: true, item: { plan_id: PLAN, index: item["index"], secret_id: SECRET } };
    },
  });
  const show = async () => {
    const { host } = render(
      <FeatureFlagsContext value={new Map([["mission_scenarios", on]])}>
        <SettingPlans client={client as unknown as RouteClient<"R17">} io={io} frame={FRAME} machineId="mch_example" sessionId="ses_example" ready kept={keptDrafts(sessionStorage, "usr_example-a", "talk")} onShown={() => {}} />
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
const registerButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find(({ textContent }) => textContent === "登録");
const stored = () => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.documentElement.outerHTML]);

beforeEach(() => {
  installLocks();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(unmountAll);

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

it("トグル mission_scenarios が Off なら、カードを出さない", async () => {
  const { host } = await open({ on: false });
  expect(host.textContent).toBe("");
});
