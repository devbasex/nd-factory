import type { CloudSetupOrder, CloudSetupReport } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { RUNTIME_FEATURES } from "@nd-factory/contracts/machine-endpoint";
import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudSetupManager } from "../src/cloud-setups.ts";
import type { CommandResult } from "../src/command.ts";
import { ok } from "./fixtures/fake-docker.ts";

// クラウドの自動設定の、指示と知らせの流れ（docs/nd-factory/detail/secrets.md の「自動設定の準備のコンテナ」）。docker は、打ったコマンドの文字で答える偽物で代える

const ID = "cst_01935b4e-7c2a-7d10-8f3e-00000000c502";
const ISSUER = "https://api.example.com/oidc/cloud";
const SUBJECT = "team_acme:prj_web";
const SEEN = "a".repeat(64);
const ROLE = "arn:aws:iam::123456789012:role/example";
const PORTAL = { start_url: "https://example.awsapps.com/start", region: "us-west-2" };
const CODE = "example-login-code";

const candidate = { value: ROLE, service_account: null, created: true, permissions: ["ReadOnlyAccess"], more_permissions: 0 };
const state = { cloud: "aws", issuer: ISSUER, subject: SUBJECT, account: { number: "123456789012", id: null }, candidates: [], more_candidates: 0, undecided: 0, hidden: false };
/** 準備のスクリプトが返す文字。作り方は準備のスクリプトと同じ */
async function token(): Promise<string> {
  const payload = Buffer.from(JSON.stringify({ ...state, candidates: [candidate] })).toString("base64url");
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(payload))).toString("hex");
  return `nd-factory-result.v1.${payload}.${hash.slice(0, 8)}.end\n`;
}

/** ログインのコマンドが出す文 */
const SCREENS: Readonly<Record<string, string>> = {
  "aws login": "Please visit the following URL:\n\nhttps://signin.example.com/authorize?state=EXAMPLE\n\nEnter the authorization code: ",
  "aws sso login": "Please visit:\n\nhttps://example.awsapps.com/start/#/device\n\nThen enter the code:\n\nABCD-EFGH\n\nhttps://example.awsapps.com/start/#/device?user_code=ABCD-EFGH\n",
  "gcloud auth login": "Go to the following link:\n\n    https://accounts.example.com/auth?state=EXAMPLE\n\nenter the verification code: ",
};

function setup({ isOn = true, targets = "[]" } = {}) {
  const calls: string[] = [];
  const written: string[] = [];
  const problems: string[] = [];
  const hooks = { onReport: (): void => undefined };
  /** スクリプトが途中で標準エラー出力に出す文 */
  const told: Record<"check" | "apply", readonly string[]> = { check: [], apply: [] };
  const at = { isOn, told, script: async (mode: string): Promise<CommandResult> => ok(mode === "check" ? JSON.stringify({ state, seen: SEEN }) : await token()) };
  const setups = createCloudSetupManager({
    docker: async (args, opts) => {
      const line = args.join(" ");
      calls.push(line);
      const input = opts?.input ?? "";
      const mode = /^mode='(check|apply)'$/m.exec(input)?.[1];
      if (mode !== undefined) {
        for (const text of at.told[mode as "check" | "apply"]) opts?.onOutput?.(text);
        return await at.script(mode);
      }
      if (input.includes("list-accounts") || line.includes("gcloud projects list")) return ok(targets);
      if (line.includes("get-caller-identity")) return ok("arn:aws:iam::123456789012:user/ops\n");
      return ok(line.includes("get-value account") ? "ops@example.com\n" : "");
    },
    stream: (args) => {
      const line = args.join(" ");
      calls.push(line);
      const [name = "", screen = ""] = Object.entries(SCREENS).find(([command]) => line.includes(` ${command} `)) ?? [];
      let exit: (code: number) => void = () => undefined;
      const exited = new Promise<number>((resolve) => (exit = resolve));
      return {
        // URL の途中で分かれて届く
        onOutput: (listener) => {
          for (const part of [screen.slice(0, 50), screen.slice(50)]) listener(part);
          if (name === "aws sso login") exit(0);
        },
        write: (text) => {
          written.push(text);
          exit(text === `${CODE}\n` ? 0 : 1);
        },
        kill: () => exit(137),
        exited,
      };
    },
    containers: { prepareLogin: async () => undefined, cloudSetupArgs: async (name) => ["run", name], cloudSetups: async () => [] },
    isOn: () => at.isOn,
    now: () => Date.now(),
    onReport: () => hooks.onReport(),
    onProblem: (reason) => problems.push(reason),
  });
  const order = (fields: object): void => setups.accept([{ setup_id: ID, ...fields } as CloudSetupOrder]);
  const start = (over: object = {}): void => order({ kind: "start", cloud: "aws", portal: null, issuer: ISSUER, subject: SUBJECT, expires_at: new Date(Date.now() + 1_800_000).toISOString(), ...over });
  /** `kind` の知らせが出るのを待ち、送り終えたことにして返す。先に出ていた知らせも送る */
  const until = async <K extends CloudSetupReport["kind"]>(kind: K): Promise<Extract<CloudSetupReport, { kind: K }>> =>
    await vi.waitFor(() => {
      for (const report of [...setups.reports()]) {
        setups.sent(report, false);
        if (report.kind === kind) return report as Extract<CloudSetupReport, { kind: K }>;
      }
      throw new Error(`${kind} がまだ無い`);
    });
  const paste = async (code = CODE): Promise<void> => {
    const { public_key } = await until("waiting");
    order({ kind: "code", sealed: await sealCode(public_key!, code) });
  };
  const runs = () => calls.filter((line) => line.startsWith("run ")).length;
  const removed = () => calls.filter((line) => line === `rm --force nd-cloud-${ID}`).length;
  return Object.assign(hooks, { at, setups, calls, written, problems, order, start, until, paste, runs, removed });
}
afterEach(() => vi.useRealTimers());

describe("ログインの形ごとに、実行の前の確かめまで進む", () => {
  it("AWS の普通のログインは、貼り付けたコードを標準入力だけで渡し、対象を選ばずに確かめを出す", async () => {
    const at = setup();
    at.start();
    await at.paste();
    expect(await at.until("checked")).toMatchObject({ signed_in_as: "ops", check: { seen: SEEN, candidates: [] } });
    expect(at.written).toEqual([`${CODE}\n`]);
    expect(at.calls.join("\n")).not.toContain(CODE);
  });

  it("会社のアクセスポータルは、コードの入った URL を出し、選んだアカウントとロールで確かめを出す", async () => {
    const list = ["Admin", "Reader"].map((role) => ({ target_id: "123456789012", role, name: "acme" }));
    const at = setup({ targets: JSON.stringify(list) });
    at.start({ portal: PORTAL });
    expect(await at.until("waiting")).toMatchObject({ url: "https://example.awsapps.com/start/#/device?user_code=ABCD-EFGH", user_code: "ABCD-EFGH", public_key: null });
    expect((await at.until("choosing")).targets).toEqual(list);
    at.order({ kind: "check", target: { target_id: "123456789012", role: "Reader" } });
    await at.until("checked");
  });

  it("Google Cloud は、使えるプロジェクトが 1 つなら聞かずに、そのプロジェクトで確かめを出す", async () => {
    const at = setup({ targets: JSON.stringify([{ projectId: "acme-prod", name: "Acme" }]) });
    at.start({ cloud: "gcp" });
    await at.paste();
    expect(await at.until("checked")).toMatchObject({ signed_in_as: "ops@example.com" });
    expect(at.calls.some((line) => line.includes("CLOUDSDK_CORE_PROJECT=acme-prod"))).toBe(true);
  });
});

it("選べる対象が上限を超えたら、入らなかった数も知らせる", async () => {
  const at = setup({ targets: JSON.stringify(Array.from({ length: 203 }, (_, n) => ({ projectId: `acme-${n}`, name: "Acme" }))) });
  at.start({ cloud: "gcp" });
  await at.paste();
  const { targets, remaining_targets } = await at.until("choosing");
  expect([targets.length, remaining_targets]).toEqual([200, 3]);
});

it("途中で失敗した後にもう一度始めると、新しいコンテナで最後まで進む", async () => {
  const at = setup();
  const working = at.at.script;
  at.at.script = async (mode) => (mode === "check" ? await working(mode) : { code: 1, stdout: "", stderr: "[detail]\nsecret\n[stopped]\n[denied] iam:CreateRole iam:TagRole <secret>\n" });
  const go = async () => {
    at.start();
    await at.paste();
    await at.until("checked");
    at.order({ kind: "apply", seen: SEEN, candidate: null });
  };
  await go();
  expect(await at.until("failed")).toEqual({ setup_id: ID, kind: "failed", problem: "denied", missing_permissions: ["iam:CreateRole", "iam:TagRole"] });
  at.at.script = working;
  await go();
  expect(await at.until("result")).toMatchObject({ result: { candidates: [candidate] } });
  expect([at.runs(), at.removed()]).toEqual([2, 2]);
});

it("実行の段を、始めた順に 1 回ずつ知らせる。調べ直しで前の段に戻さず、確かめの前に調べる段は知らせない", async () => {
  const at = setup();
  at.at.told.check = ["[progress] [stepLook]\n"];
  // 行の途中で分かれて届く。調べ直しと、クラウドの文が混ざる
  at.at.told.apply = ["[progress] [step", "Look]\n[progress] [stepServices]\nsecret [progress] [stepPool]\n", "[progress] [stepLook]\n[progress] [stepProvider]\n"];
  const steps: string[] = [];
  at.start();
  await at.paste();
  await at.until("checked");
  expect(at.setups.reports()).toEqual([]);
  const add = at.setups.reports;
  at.onReport = () => void steps.push(...add().flatMap((report) => (report.kind === "step" ? [report.step] : [])));
  at.order({ kind: "apply", seen: SEEN, candidate: null });
  await at.until("result");
  expect([...new Set(steps)]).toEqual(["look", "services", "provider", "save"]);
});

it("違うコードを貼り付けたら、ログインの失敗として知らせ、片付ける", async () => {
  const at = setup();
  at.start();
  await at.paste("wrong");
  expect(await at.until("failed")).toMatchObject({ problem: "login" });
  expect(at.removed()).toBe(1);
});

it("同じ指示を渡し直されても、二重に始めない。サーバーが知らせを断ったら、止めて片付ける", async () => {
  const at = setup();
  at.start();
  at.start();
  await at.until("waiting");
  expect(at.runs()).toBe(1);
  at.order({ kind: "code", sealed: { epk: "x", iv: "x", data: "x" } });
  const [received] = at.setups.reports();
  if (received !== undefined) at.setups.sent(received, true);
  await at.setups.idle();
  expect([at.setups.busy(), at.removed()]).toEqual([false, 1]);
});

it("ログインを 10 分待っても済まなければ、片付ける", async () => {
  const at = setup();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  at.start();
  await vi.waitFor(() => expect(at.setups.reports()).toMatchObject([{ kind: "waiting" }]));
  vi.advanceTimersByTime(600_000);
  await at.setups.idle();
  expect([at.setups.reports(), at.removed()]).toEqual([[], 1]);
});

it("起こし直して鍵を失った準備の指示には、失敗を知らせて始め直せるようにする", () => {
  const at = setup();
  at.order({ kind: "apply", seen: SEEN, candidate: null });
  expect(at.setups.reports()).toEqual([{ setup_id: ID, kind: "failed", problem: "other" }]);
});

describe("フィーチャートグル cloud_setup", () => {
  it("nd ランタイムは機能 cloud_setup を知らせ、トグルの既定は On である", () => {
    expect(RUNTIME_FEATURES).toContain("cloud_setup");
    expect(FEATURE_FLAGS.cloud_setup.defaultValue).toBe(true);
  });

  it("Off の間は、指示が届いてもコンテナを 1 つも作らない。途中で Off になったら止めて片付ける", async () => {
    const off = setup({ isOn: false });
    off.start();
    await off.setups.idle();
    expect([off.calls, off.setups.reports()]).toEqual([[], []]);

    const at = setup();
    at.start();
    await at.until("waiting");
    at.at.isOn = false;
    at.setups.refresh();
    await at.setups.idle();
    expect([at.setups.busy(), at.removed()]).toEqual([false, 1]);
  });
});
