import type { CloudName } from "@nd-factory/contracts/cloud-federation";
import { type CloudSetupReport, cloudSetupReportResponse, cloudSetupsResponse } from "@nd-factory/contracts/machine-endpoint";
import { sealCode } from "@nd-factory/core/sealed-code";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCloudSetupManager } from "../../nd-runtime/src/cloud-setups.ts";
import { LOGIN_CODE, LOGIN_SECRET, setupDocker, type SetupDocker } from "../../nd-runtime/test/fixtures/setup-docker.ts";
import type { LocalDeps } from "../src/modules/local/index.ts";
import { pcOf } from "./modules/short-heartbeat-harness.ts";
import { human, MCH, OWNER, PRJ, TEAM, world } from "./modules/world.ts";

// クラウドの自動設定の通し。人の操作（API）・PC の経路・nd ランタイム・準備のスクリプトをつなぎ、偽の aws と gcloud で、連携の値の保存まで進める

const ISSUER = "https://api.example.com/oidc/cloud";
const ME = human(OWNER);
// トグルの値の控えが切れる長さ
const FLAG_HELD_MS = 120_000;

let docker: SetupDocker;
beforeEach(() => {
  docker = setupDocker();
});
afterEach(() => docker.remove());

async function setup() {
  const logs: string[] = [];
  const logSink = (line: string): void => void logs.push(line);
  const w = world({ cloudIssuer: ISSUER, logSink });
  const cloudSigner = { config: { issuer: ISSUER, signingKeys: [], activeSlot: "k1" }, signer: {} } as unknown as NonNullable<LocalDeps["cloudSigner"]>;
  const pc = await pcOf(w, { features: ["cloud_setup"], logSink, local: { cloudSigner } });
  pc.flag("cloud_setup", true);
  await pc.beat({}, FLAG_HELD_MS);

  const sent: unknown[] = [];
  let arrived = (): void => undefined;
  const setups = createCloudSetupManager({
    docker: docker.runner,
    stream: docker.stream,
    // 引数の中身とイメージの選び方は、apps/nd-runtime/test/cloud-setups.integration.test.ts が本物の作り手で見る
    containers: { prepareLogin: async () => undefined, cloudSetupArgs: async (name) => ["run", "--name", name, "--label", "dev.nd-factory.role=cloud-setup"], cloudSetups: async () => [...docker.boxes.keys()] },
    isOn: () => true,
    now: () => w.now.ms,
    onReport: () => arrived(),
    onProblem: (reason) => logs.push(reason),
  });
  const take = async () => setups.accept(cloudSetupsResponse.parse((await pc.request("cloud_setups/list", {})).body).setups);
  /** nd ランタイムと同じく、知らせを 1 件ずつ送る。`kind` を送り終えるまで続ける */
  const until = async (kind: CloudSetupReport["kind"]): Promise<void> => {
    for (;;) {
      const next = new Promise<void>((resolve) => (arrived = resolve));
      const [report] = setups.reports();
      if (report === undefined) {
        await next;
        continue;
      }
      sent.push(report);
      const reply = await pc.request("cloud_setup_reports/create", report);
      expect(cloudSetupReportResponse.parse(reply.body).result, JSON.stringify(report)).toBe("recorded");
      setups.sent(report, false);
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
    await press("code", { cloud, setup_id, sealed: await sealCode((await shown())["public_key"]!, LOGIN_CODE) });
    await until("checked");
    await press("confirm", { cloud, setup_id, revision: 1, candidate: null });
    await until("result");
    return await shown();
  };
  return { w, logs, sent, run, project };
}

it.each([
  ["aws", { role_arn: expect.stringMatching(/^arn:aws:iam::123456789012:role\/nd-factory-[0-9a-f]{16}$/) }],
  ["gcp", { provider: expect.stringMatching(/^\/\/iam\.googleapis\.com\/projects\/123456789012\/locations\/global\/workloadIdentityPools\/nd-factory-[0-9a-f]{16}\/providers\/nd-factory$/) }],
] as const)("連携していない %s で始めると、値を写さずに、作ったロールかプロバイダが保存され、認証はどこにも残らない", async (cloud, saved) => {
  const at = await setup();
  expect(at.project()["cloud_federation"]).toBeUndefined();
  expect(await at.run(cloud)).toMatchObject({ state: "saved" });
  expect(at.project()["cloud_federation"]).toMatchObject({ [cloud]: { ...saved, delivery: "always" } });
  expect(docker.boxes.size).toBe(0);

  // サーバーの行・PC からの要求・両方のログ・Docker の引数
  const tables = (["local", "projects", "audit"] as const).map((name) => at.w.table.rows(name));
  const seen = JSON.stringify([tables, at.sent, at.logs, docker.calls, docker.base.calls]);
  expect(seen).toContain(TEAM);
  for (const secret of [LOGIN_CODE, LOGIN_SECRET]) expect(seen).not.toContain(secret);
});
