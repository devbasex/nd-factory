import { afterEach, beforeEach, expect, it } from "vitest";
import type { FrameState, RouteClient } from "../src/app/operations.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { SecretTransfer } from "../src/screens/secret-transfer.tsx";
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

async function open({ holder = { holder: "user" }, plan = null, secrets = [] }: { holder?: Parameters<typeof SecretTransfer>[0]["holder"]; plan?: Row | null; secrets?: Row[] } = {}) {
  const { client, calls } = clientOf({
    "secret_scans.list": () => list([{ scan_id: SCAN, machine_id: MACHINE, state: "scanned", candidates: CANDIDATES, scanned_at: AT, plan, created_at: AT, expires_at: "2099-01-01T00:00:00.000Z" }]),
    "secret_transfers.list": () => list([]),
    "secrets.list": () => list(secrets),
    "secret_transfers.create": () => ({ ok: true, item: {} }),
    "setting_plans.apply": () => ({ ok: true, item: {} }),
  });
  const { host } = render(
    <SessionFeedContext value={FEED}>
      <SecretTransfer client={client as unknown as RouteClient<"R14">} io={io} frame={FRAME} holder={holder} returnTo="/me" />
    </SessionFeedContext>,
  );
  await settle();
  const writes = () => calls.filter(({ name }) => !name.endsWith(".list")).map(({ name, item: { idempotency_key: _, ...item } }) => ({ name, item }));
  return { host, writes };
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
