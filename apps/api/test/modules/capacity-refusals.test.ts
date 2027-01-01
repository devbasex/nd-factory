import { capacity, CAPACITY_RULES, type CapacityCode } from "@nd-factory/contracts/capacity";
import { MAX_ITEMS } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { PLUGINS_MAX } from "@nd-factory/contracts/plugins";
import { ITEM_REASONS, type ReasonDef, REQUEST_REASONS } from "@nd-factory/contracts/reasons";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { ACCOUNT_GROUPS_MAX } from "@nd-factory/contracts/rows/account-groups";
import { machineCountCodec, SESSION_CONTAINERS_MAX, SESSION_SECRETS_MAX } from "@nd-factory/contracts/rows/local";
import { TERMINALS_PER_SESSION } from "@nd-factory/contracts/rows/local/session-terminals";
import { globalFlagCodec, saasOwnerCodec, saasOwnerMarkCodec } from "@nd-factory/contracts/rows/saas";
import { SECRET_VALUE_MAX_BYTES } from "@nd-factory/contracts/rows/secrets";
import { allowedDomainCodec, pluginCodec } from "@nd-factory/contracts/rows/users";
import { dispatch } from "@nd-factory/core/dispatch";
import { describe, expect, it } from "vitest";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { TOOLS } from "./connector-harness.ts";
import { customWorld } from "./custom-harness.ts";
import { fakeEditorStore } from "./editor-store-fake.ts";
import { fakePasskey } from "./fake-passkey.ts";
import { fakeConnections } from "./machine-harness.ts";
import { human, id, INC, MCH, MCH2, MEMBER, OTHER_TEAM, OWNER, PRJ, SES, TEAM, uuid, world } from "./world.ts";

// 待っても通らない上限（理由の表で ground が capacity のもの）で断ると、今の値・上限・減らし方の 3 つが出る（#3922）。
// 理由は表から並べるので、表に足した理由の断らせ方をここへ足さないと落ちる。値の細かい場合は、操作ごとのテストが確かめる

const [ME, HIM] = [human(OWNER), human(MEMBER)];
const AT = "2026-12-01T00:00:00.000Z";
const SHA = "a".repeat(40);
const base = { schema_version: 1, version: 1, incarnation: INC } as const;
const times = (count: number): number[] => Array.from({ length: count }, (_, n) => n);
const session = (n: number) => `ses_${uuid(0x100 + n)}` as typeof SES;

// 文字の数は形の上限に収まり、バイトの数が値の上限を超える値
const TOO_LONG = "あ".repeat(Math.floor(SECRET_VALUE_MAX_BYTES / 3) + 1);

// どのリポジトリも読め、文書も画像も上限より大きく、ファイルの一覧は途中で切れている GitHub
const github = {
  contents: async () => ({
    query: async () => ({ file: { oid: SHA, byteSize: 100_000_000 } }),
    get: async (path: string) => (path.includes("/trees/") ? { truncated: true, tree: [{ path: "a", type: "blob", sha: SHA, size: 1, mode: "100644" }] } : { tree: { sha: SHA } }),
  }),
  exchangeCode: async () => "example-token",
  installationsOfUser: async () => ({ atLeast: 1_001 }),
} as unknown as GithubApp;

function setup(...flags: string[]) {
  const w = world({ github, encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }), editors: { store: fakeEditorStore(), relay: fakeConnections(), relayUrl: "wss://relay.example.com/acme-test-ws" } });
  for (const name of flags) w.table.seed("saas", writeRow(globalFlagCodec, { ...base, name, on: true, updated_at: AT } as never));
  for (const machine_id of [MCH, MCH2]) w.machine(machine_id, OWNER, { containers: "ready", runtime_features: ["editor", "terminal", "session_move"] });
  const secret = async (n: number, value = "example-value", place: object = { holder: "team", team_id: TEAM, project_ids: [PRJ] }) =>
    await w.call(ME, "secrets.create", { ...place, name: `ACME_TOKEN_${n}`, kind: "env", delivery: "always", description: "見本の用途", value });
  const start = () => w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" });
  return { ...w, secret, start };
}

type Refusals = readonly (() => Promise<unknown>)[];

// 理由ごとの断らせ方。API の断る所が 2 つ以上ある理由は、所ごとに並べる
const REFUSALS: Partial<Record<CapacityCode, Refusals>> = {
  too_many_items: [
    async () => {
      const items = times(MAX_ITEMS + 1).map((n) => ({ project_id: id("prj", n) }));
      return await dispatch({ endpoint: "user", channel: "screen", operation: "projects.get", token: null, principal: ME, items, requestId: "req-1", remainingMs: () => 10_000 }, setup().deps);
    },
  ],
  allowed_domain_limit: [
    async () => {
      const w = setup();
      for (const n of times(100)) w.table.seed("users", writeRow(allowedDomainCodec, { ...base, user_id: OWNER, domain: `d${n}.example.com`, created_at: AT }));
      return await w.call(ME, "allowed_domains.create", { domain: "more.example.com" });
    },
  ],
  local_browser_limit: [
    async () => {
      const w = setup("local_browser");
      const create = (n: number) => w.call(ME, "local_browsers.create", { name: "macOS の Chrome", os: "macos", public_key: `B${String(n).padStart(86, "A")}` });
      for (const n of times(20)) await create(n);
      return await create(20);
    },
  ],
  machine_limit_reached: [
    async () => {
      const w = setup();
      w.table.seed("local", writeRow(machineCountCodec, { ...base, user_id: OWNER, active: 10 }));
      return await w.call(ME, "machines.create", { fingerprint: `SHA256:${"A".repeat(43)}`, name: "acme-pc" });
    },
  ],
  mfa_method_limit: [
    async () => {
      const w = setup("mfa");
      const ask = () => w.call(ME, "mfa_challenges.create", { purpose: "register_passkey" });
      for (const _ of times(10)) {
        const { item } = await ask();
        await w.call(ME, "mfa_methods.create", { kind: "passkey", challenge_id: item["challenge_id"], name: "Mac の Chrome", response_json: fakePasskey().register(String(item["options_json"])) });
      }
      return await ask();
    },
  ],
  developer_mode_limit: [
    async () => {
      const w = setup("local_browser");
      w.table.seed("saas", writeRow(saasOwnerCodec, { schema_version: 1, incarnation: INC, user_id: OWNER, added_at: AT }));
      w.table.seed("saas", writeRow(saasOwnerMarkCodec, { ...base, owners: 1, assigned_at: AT }));
      const turnOn = (n: number) => {
        w.project(id("prj", 0x100 + n), TEAM);
        return w.read(ME, "saas_developer_modes.update", { project_id: id("prj", 0x100 + n), on: true });
      };
      for (const n of times(20)) await turnOn(n);
      return await turnOn(20);
    },
  ],
  github_repositories_too_many: [
    async () => {
      const w = setup();
      const { item } = await w.call(ME, "github_installations.start", { team_id: TEAM });
      return await w.call(ME, "github_installations.verify", { team_id: TEAM, state: item["state"], code: "example-code" });
    },
  ],
  plugin_limit: [
    async () => {
      const w = setup("plugins");
      for (const n of times(PLUGINS_MAX)) {
        const row = { ...base, plugin_id: `plg_${uuid(0x900 + n)}` as const, user_id: OWNER, name: `acme-${n}`, kind: "plugin" as const, source: "github" as const, repository: "acme/web", path: "", commit_sha: SHA, scope: { kind: "all" as const, excluded_project_ids: [] }, contents: [], enabled: true, added_via: { channel: "screen" as const, agent: false }, created_at: AT };
        w.table.seed("users", writeRow(pluginCodec, row));
      }
      return await w.call(ME, "plugins.create", { repository: "acme/web", path: "", commit_sha: SHA });
    },
  ],
  plugin_too_large: [async () => await setup("plugins").call(ME, "plugins.create", { repository: "acme/web", path: "", commit_sha: SHA })],
  connector_tools_too_large: [
    async () => {
      const w = customWorld();
      const connection_id = await w.add();
      w.upstream.tools = times(20).map((n) => ({ ...TOOLS[0]!, name: `tool-${n}`, description: "x".repeat(16_000) }));
      const { items } = await w.read(ME, "connection_tools.list", { connection_id });
      return await w.read(ME, "connection_tools.accept", { connection_id, tools: items.map(({ name, digest }) => ({ name, digest })) });
    },
  ],
  too_many_projects: [
    async () => {
      const w = setup("secret_shares");
      w.seat(OTHER_TEAM, OWNER, "owner");
      await w.secret(1, undefined, { holder: "project", project_id: PRJ });
      const share = (n: number) => {
        w.project(id("prj", 0x100 + n), OTHER_TEAM);
        return w.call(ME, "secret_shares.create", { project_id: PRJ, name: "ACME_TOKEN_1", to_project_id: id("prj", 0x100 + n) });
      };
      for (const n of times(20)) await share(n);
      return await share(20);
    },
  ],
  too_many_secrets: [
    // いつも渡すシークレットが、始めるセッションに渡せる数を超える
    async () => {
      const w = setup();
      for (const n of times(SESSION_SECRETS_MAX + 1)) await w.secret(n);
      return await w.start();
    },
    // 動いているセッションへ足すと超える
    async () => {
      const w = setup();
      const { item } = await w.secret(1);
      w.session({ secret_ids: times(SESSION_SECRETS_MAX).map((n) => `sec_${uuid(0x9000 + n)}` as never) });
      return await w.call(ME, "session_secrets.give", { machine_id: MCH, session_id: SES, secret_ids: [item["secret_id"]] }, false);
    },
  ],
  account_group_limit: [
    async () => {
      const w = setup("account_groups");
      for (const n of times(ACCOUNT_GROUPS_MAX)) await w.call(ME, "account_groups.create", { name: `acme-${n}` });
      return await w.call(ME, "account_groups.create", { name: "acme-more" });
    },
  ],
  value_too_long: [
    async () => await setup().secret(1, TOO_LONG),
    async () => {
      const w = setup();
      const { item } = await w.secret(1);
      return await w.read(ME, "secrets.update", { holder: "team", team_id: TEAM, secret_id: item["secret_id"], version: 1, value: TOO_LONG });
    },
  ],
  too_many_teams: [
    async () => {
      const w = setup();
      for (const n of times(80)) w.seat(id("team", 0x100 + n), MEMBER, "member");
      return await w.call(HIM, "users.delete", { version: 1 });
    },
  ],
  session_containers_full: [
    async () => {
      const w = setup();
      for (const n of times(SESSION_CONTAINERS_MAX)) w.session({ session_id: session(n) });
      return await w.start();
    },
    // 停止中のセッションを、満杯の別の PC で再開する
    async () => {
      const w = setup("session_move");
      w.session({ state: "stopped" });
      for (const n of times(SESSION_CONTAINERS_MAX)) w.session({ machine_id: MCH2, session_id: session(n) });
      return await w.read(ME, "session_containers.resume", { machine_id: MCH, session_id: SES, to_machine_id: MCH2 });
    },
  ],
  terminal_limit: [
    async () => {
      const w = setup("terminal_panel");
      w.session();
      const open = () => w.call(ME, "session_terminals.open", { machine_id: MCH, session_id: SES }, false);
      for (const _ of times(TERMINALS_PER_SESSION)) await open();
      return await open();
    },
  ],
  document_too_large: ["documents.get", "documents.image"].map((operation) => async () => await setup().read(ME, operation, { project_id: PRJ, repository: "acme/web", commit: SHA, path: operation === "documents.get" ? "docs/a.md" : "docs/a.png" })),
};

// API に断る所がまだ無い理由。断る所を作ったら、ここから外して断らせ方を足す
const NOT_REFUSED_YET: readonly string[] = ["monthly_cap_reached"];

const codes = [...new Set([...REQUEST_REASONS, ...ITEM_REASONS, ...OPERATIONS.flatMap((op) => op.reasons)].filter(({ ground }: ReasonDef) => ground === "capacity").map(({ code }) => code))].filter((code) => !NOT_REFUSED_YET.includes(code)) as CapacityCode[];

describe("待っても通らない上限で断るとき", () => {
  it.each(codes)("%s は、今の値・上限・減らし方の 3 つを返す", async (code) => {
    const refusals = REFUSALS[code] ?? [];
    expect(refusals.length, "この理由の断らせ方が REFUSALS に無い").toBeGreaterThan(0);
    for (const refuse of refusals) {
      const refused = (await refuse()) as { readonly reason?: string; readonly capacity?: unknown };
      expect(refused).toMatchObject({ reason: code, capacity: { reduce: CAPACITY_RULES[code].reduce } });
      const { now, limit, unit } = capacity.parse(refused.capacity);
      expect(CAPACITY_RULES[code].units).toContain(unit);
      expect(limit).toBeGreaterThan(0);
      expect(now).toBeGreaterThanOrEqual(limit);
    }
  });
});
