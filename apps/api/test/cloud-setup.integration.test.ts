import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type CloudSetupReport, cloudSetupReportResponse, cloudSetupsResponse } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { LocalDeps } from "../src/modules/local/index.ts";
import { pcOf } from "./modules/short-heartbeat-harness.ts";
import { human, MCH, OWNER, PRJ, TEAM, world } from "./modules/world.ts";

// クラウドの自動設定の通し。人の操作（API）・PC の経路・nd ランタイム・準備のスクリプトをつなぎ、偽の aws と gcloud で、連携の値の保存まで進める。
// apps/* どうしは import しないので、nd ランタイムの側はパスで渡して別のプロセスで動かす

const RUNTIME = fileURLToPath(new URL("../../nd-runtime/test/fixtures/cloud-setup-process.ts", import.meta.url));

const ISSUER = "https://api.example.com/oidc/cloud";
const ME = human(OWNER);
// トグルの値の控えが切れる長さ
const FLAG_HELD_MS = 120_000;

type End = { readonly boxes: number; readonly calls: unknown; readonly problems: readonly string[] };
type Said = { readonly login?: { readonly code: string; readonly secret: string }; readonly report?: CloudSetupReport; readonly end?: End };

/** nd ランタイムの側のプロセス。1 行 1 件の JSON で話す */
function startRuntime() {
  const child = spawn(process.execPath, [RUNTIME], { stdio: "pipe" });
  const errors: string[] = [];
  child.stderr.on("data", (chunk: Buffer) => errors.push(chunk.toString("utf8")));
  // 先に落ちたときは、次に読むところが理由を出す
  child.stdin.on("error", () => undefined);
  const exited = new Promise<void>((resolve) => child.on("close", () => resolve()));
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const read = async <K extends keyof Said>(key: K): Promise<NonNullable<Said[K]>> => {
    const next = await lines.next();
    const said = next.done === true ? undefined : (JSON.parse(next.value) as Said)[key];
    if (said === undefined) throw new Error(`nd ランタイムの側から ${key} が来ない: ${String(next.value)} ${errors.join("")}`);
    return said;
  };
  return {
    errors,
    read,
    tell: (line: object): void => void child.stdin.write(`${JSON.stringify(line)}\n`),
    /** 標準入力を閉じると、一時ファイルを消して終わる */
    close: async (): Promise<void> => {
      child.stdin.end();
      await exited;
    },
    finish: async (): Promise<End> => {
      child.stdin.end();
      return await read("end");
    },
  };
}

let runtime: ReturnType<typeof startRuntime>;
beforeEach(() => {
  runtime = startRuntime();
});
afterEach(() => runtime.close());

async function setup() {
  const logs: string[] = [];
  const logSink = (line: string): void => void logs.push(line);
  const w = world({ cloudIssuer: ISSUER, logSink });
  const cloudSigner = { config: { issuer: ISSUER, signingKeys: [], activeSlot: "k1" }, signer: {} } as unknown as NonNullable<LocalDeps["cloudSigner"]>;
  const pc = await pcOf(w, { features: ["cloud_setup"], logSink, local: { cloudSigner } });
  pc.flag("cloud_setup", true);
  await pc.beat({}, FLAG_HELD_MS);

  const sent: unknown[] = [];
  const login = await runtime.read("login");
  const take = async () => runtime.tell({ now: w.now.ms, orders: cloudSetupsResponse.parse((await pc.request("cloud_setups/list", {})).body).setups });
  /** 知らせを 1 件ずつサーバーへ送る。`kind` を送り終えるまで続ける */
  const until = async (kind: CloudSetupReport["kind"]): Promise<void> => {
    for (;;) {
      const report = await runtime.read("report");
      sent.push(report);
      const reply = await pc.request("cloud_setup_reports/create", report);
      expect(cloudSetupReportResponse.parse(reply.body).result, JSON.stringify(report)).toBe("recorded");
      runtime.tell({ now: w.now.ms, sent: true });
      if (report.kind === kind) return;
    }
  };
  const press = async (verb: string, item: object) => {
    const done = await w[verb === "create" ? "call" : "read"](ME, `cloud_setups.${verb}`, { project_id: PRJ, ...item });
    expect(done, verb).toMatchObject({ ok: true });
    await take();
    return done.item;
  };
  const shown = async () => ((await w.read(ME, "cloud_setups.get", { project_id: PRJ })).item["setups"] as Record<string, never>[])[0]!;
  const project = () => w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" })!;
  /** ボタンを押してから、確かめて保存されるまで。写して入れるのは、ページに出たコードだけ */
  const run = async (cloud: CloudName) => {
    const { setup_id } = await press("create", { machine_id: MCH, cloud, ...(cloud === "aws" ? { portal: null } : {}) });
    await until("waiting");
    await press("code", { cloud, setup_id, sealed: await sealCode((await shown())["public_key"]!, login.code) });
    await until("checked");
    await press("confirm", { cloud, setup_id, revision: 1, candidate: null });
    await until("result");
    return await shown();
  };
  return { w, logs, sent, login, run, project };
}

it.each([
  ["aws", { role_arn: expect.stringMatching(/^arn:aws:iam::123456789012:role\/nd-factory-[0-9a-f]{16}$/) }],
  ["gcp", { provider: expect.stringMatching(/^\/\/iam\.googleapis\.com\/projects\/123456789012\/locations\/global\/workloadIdentityPools\/nd-factory-[0-9a-f]{16}\/providers\/nd-factory$/) }],
] as const)("連携していない %s で始めると、値を写さずに、作ったロールかプロバイダが保存され、認証はどこにも残らない", async (cloud, saved) => {
  const at = await setup();
  expect(at.project()["cloud_federation"]).toBeUndefined();
  expect(await at.run(cloud)).toMatchObject({ state: "saved" });
  expect(at.project()["cloud_federation"]).toMatchObject({ [cloud]: { ...saved, delivery: "always" } });
  const end = await runtime.finish();
  expect(end.boxes).toBe(0);

  // サーバーの行・PC からの要求・両方のログ・Docker の引数
  const tables = (["local", "projects", "audit"] as const).map((name) => at.w.table.rows(name));
  const seen = JSON.stringify([tables, at.sent, at.logs, end, runtime.errors]);
  expect(seen).toContain(TEAM);
  for (const secret of [at.login.code, at.login.secret]) expect(seen).not.toContain(secret);
});
