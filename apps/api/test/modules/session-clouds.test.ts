import type { MachineRow } from "@nd-factory/contracts/rows/local";
import { describe, expect, it } from "vitest";
import { sessionInstructions } from "../../src/modules/local/containers.ts";
import { human, MCH, OUTSIDER, OWNER, PRJ, refusal, SES, uuid, world } from "./world.ts";

// 始める・再開するセッションに、クラウドの 1 時間の証明を渡すかを決める所（#1008。docs/nd-factory/detail/secrets.md の「渡し方」）。
// 偽の表の上で、プロジェクトの設定から始める操作・マシンへの指示までを動かす。値はすべて作り物

const ISSUER = "https://api.example.com/oidc/cloud";
const ROLE = "arn:aws:iam::123456789012:role/acme-deploy";
const PROVIDER = "//iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/acme-pool/providers/nd-factory";
const PROJECT_KEY = { pk: `PROJECT#${PRJ}`, sk: "PROJECT" };
const ME = human(OWNER);

function setup(options: { isPrivate?: () => boolean; configured?: boolean } = {}) {
  const w = world({ ...(options.configured === false ? {} : { cloudIssuer: ISSUER }), encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }), ...(options.isPrivate === undefined ? {} : { isPrivate: options.isPrivate }) });
  w.machine(MCH, OWNER, { containers: "ready", runtime_features: ["cloud_tokens"] });
  // AWS は「いつも渡す」、Google Cloud は「選んだ回だけ」
  const federate = async () => {
    const version = () => Number(w.table.row("projects", PROJECT_KEY)?.["version"]);
    expect(await w.read(ME, "cloud_federations.update", { project_id: PRJ, version: version(), cloud: "aws", role_arn: ROLE, delivery: "always" })).toMatchObject({ ok: true });
    expect(await w.read(ME, "cloud_federations.update", { project_id: PRJ, version: version(), cloud: "gcp", provider: PROVIDER, service_account: null, delivery: "ask" })).toMatchObject({ ok: true });
  };
  const offered = async (who = ME) => w.read(who, "session_clouds.list", { project_id: PRJ, repository: "acme/web" });
  const create = (item: object = {}) => w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...item });
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  // マシンへの start の指示。withCloudTokens は、受け取れる nd ランタイムが付ける印
  const handed = async (withCloudTokens = true) => (await sessionInstructions(w.db, machineRow(), { withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis: true, withCloudTokens, nowMs: w.now.ms })).instructions;
  const started = async (item: object = {}) => {
    const made = await create(item);
    expect(made).toMatchObject({ ok: true });
    const sessionId = made.item["session_id"] as string;
    return (await handed()).find((i) => i.session_id === sessionId);
  };
  return { ...w, federate, offered, create, handed, started };
}

describe("始める前に出す一覧（session_clouds.list）", () => {
  it("設定のあるクラウドと渡し方を出し、公開リポジトリでは「いつも渡す」も選択制にする", async () => {
    const closed = setup();
    await closed.federate();
    expect((await closed.offered()).items).toEqual([
      { cloud: "aws", delivery: "always" },
      { cloud: "gcp", delivery: "ask" },
    ]);
    const open = setup({ isPrivate: () => false });
    await open.federate();
    expect((await open.offered()).items).toEqual([
      { cloud: "aws", delivery: "ask" },
      { cloud: "gcp", delivery: "ask" },
    ]);
  });

  it("連携を書かない設置と設定の無いプロジェクトでは空で、ほかのチームの人には 404 を返す", async () => {
    expect((await setup({ configured: false }).offered()).items).toEqual([]);
    const w = setup();
    expect((await w.offered()).items).toEqual([]);
    await w.federate();
    expect(await w.offered(human(OUTSIDER))).toEqual(refusal(404, "not_found"));
  });
});

describe("始めるときに証明を渡すクラウドを決める", () => {
  it("省けば非公開のリポジトリの「いつも渡す」だけ、選べばその通りに渡し、そのクラウドの CLI を入れる", async () => {
    const w = setup();
    await w.federate();
    expect(await w.started()).toMatchObject({ cloud_tokens: true, clis: ["aws"] });
    expect(await w.started({ clouds: ["gcp"] })).toMatchObject({ cloud_tokens: true, clis: ["gcloud"] });
    expect(await w.started({ clouds: ["aws", "gcp"] })).toMatchObject({ cloud_tokens: true, clis: ["aws", "gcloud"] });
    const none = await w.started({ clouds: [] });
    expect(none).not.toHaveProperty("cloud_tokens");
    expect(none).not.toHaveProperty("clis");
  });

  it("公開リポジトリで選ばずに始めると、どの証明も渡さない", async () => {
    const w = setup({ isPrivate: () => false });
    await w.federate();
    expect(await w.started()).not.toHaveProperty("cloud_tokens");
  });

  it("設定の無いクラウドを指して始められない", async () => {
    const w = setup();
    expect(await w.create({ clouds: ["aws"] })).toEqual(refusal(409, "state_mismatch"));
    expect(await setup({ configured: false }).create({ clouds: ["gcp"] })).toEqual(refusal(409, "state_mismatch"));
  });

  it("受け取れない前の版の nd ランタイムには印も CLI も付けず、連携の無いまま始めさせる", async () => {
    const w = setup();
    await w.federate();
    await w.started();
    const [instruction] = await w.handed(false);
    expect(instruction).toMatchObject({ kind: "start" });
    expect(instruction).not.toHaveProperty("cloud_tokens");
    expect(instruction).not.toHaveProperty("clis");
  });

  // NOTE: 現状固定（#3712 のリファクタリングの前）。根拠は仕様でなく今の出力
  it("受け取れない前の版でも、シークレットに要る CLI だけは付ける（現状固定）", async () => {
    const w = setup();
    await w.federate();
    const id = (await w.started({ clouds: ["gcp"] }))!.session_id;
    const key = { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${id}` };
    w.table.seed("local", { ...w.table.row("local", key)!, secret_ids: [`sec_${uuid(0x99)}`] });
    const [instruction] = await w.handed(false);
    expect(instruction).toMatchObject({ kind: "start", secrets: true });
    expect(instruction).not.toHaveProperty("cloud_tokens");
    expect(instruction).not.toHaveProperty("clis");
  });

  it("再開すると選び直した分を渡し、選ばなければ「いつも渡す」分に戻る", async () => {
    const w = setup();
    await w.federate();
    const resume = (item: object) => w.call(ME, "session_containers.resume", { machine_id: MCH, session_id: SES, ...item }, false);
    w.session({ session_id: SES, repository: "acme/Web", state: "stopped", clouds: ["gcp"] });
    expect(await resume({})).toMatchObject({ ok: true });
    expect((await w.handed()).find((i) => i.session_id === SES)).toMatchObject({ cloud_tokens: true, clis: ["aws"] });
    w.session({ session_id: SES, repository: "acme/Web", state: "stopped", clouds: ["aws"] });
    expect(await resume({ clouds: [] })).toMatchObject({ ok: true });
    expect((await w.handed()).find((i) => i.session_id === SES)).not.toHaveProperty("cloud_tokens");
  });
});
