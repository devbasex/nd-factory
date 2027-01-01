import { createHash } from "node:crypto";
import type { EncryptCommand } from "@aws-sdk/client-kms";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { KMS_DIRECT_MAX_BYTES, secretCodec, secretNameCodec, type SecretRow } from "@nd-factory/contracts/rows/secrets";
import { seatKey } from "@nd-factory/contracts/rows/teams";
import { cognitoSubjectCodec } from "@nd-factory/contracts/rows/users";
import { SECRET_TOOLS } from "@nd-factory/contracts/secret-tools";
import type { Principal } from "@nd-factory/core/auth";
import { describe, expect, it } from "vitest";
import { createSecretEncryptor, type SecretEncryptor } from "../../src/modules/secrets/encrypt.ts";
import { delegation, human, id, INC, MEMBER, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, T0, TEAM, uuid, world } from "./world.ts";

// シークレットの登録（#754）。振り分けと本物のハンドラーを、偽の表と偽の暗号化の上で動かす

const VALUE = "acme-registry-value-1";
const [ME, HIM, OUT] = [human(OWNER), human(MEMBER), human(OUTSIDER)];
const inTeam = { holder: "team", team_id: TEAM };
const inProject = { holder: "project", project_id: PRJ };
const mine = { holder: "user" };
const settings = { kind: "env", delivery: "always" };
const purpose = { description: "社内のレジストリ" };
const teamSecret = { ...inTeam, name: "NPM_TOKEN", ...settings, ...purpose, project_ids: [PRJ], value: VALUE };
const projectSecret = { ...inProject, name: "NPM_TOKEN", ...settings, ...purpose, value: VALUE };
const userSecret = { ...mine, name: "NPM_TOKEN", ...settings, ...purpose, project_ids: [PRJ], value: VALUE };
const HOLDERS = [
  ["利用者", mine, userSecret, OWNER],
  ["プロジェクト", inProject, projectSecret, PRJ],
  ["チーム", inTeam, teamSecret, TEAM],
] as const;

function secretWorld(encrypt?: SecretEncryptor) {
  const lines: string[] = [];
  const encrypted: { value: string; holder_id: string; secret_id: string }[] = [];
  // 本物と同じく、4 KB を超える値だけを包んだ暗号文として返す
  const fake: SecretEncryptor = async (value, ref) => {
    encrypted.push({ value, ...ref });
    return { ciphertext: new Uint8Array([encrypted.length]), ...(Buffer.byteLength(value) > KMS_DIRECT_MAX_BYTES ? { envelope: "esdk" as const } : {}) };
  };
  const w = world({ encrypt: encrypt ?? fake, logSink: (line) => lines.push(line) });
  const kinds = () => w.table.rows("secrets").map((r) => String(r["sk"]).split("#")[0]).sort();
  const ciphertexts = () => w.table.rows("secrets").filter((r) => String(r["sk"]).startsWith("VALUE#")).map((r) => [...(r["ciphertext"] as Uint8Array)]);
  const names = async (principal: Principal, holder: object) => (await w.read(principal, "secrets.list", holder)).items.map((i) => i["name"]);
  return { ...w, lines, encrypted, kinds, ciphertexts, names };
}

const secretRowOf = (w: ReturnType<typeof secretWorld>) => w.table.rows("secrets").find((r) => String(r["sk"]).startsWith("SECRET#"))!;

describe("シークレットの登録", () => {
  it.each(HOLDERS)("%s の置き場に作成・一覧・変更・削除ができ、値は返らない", async (_label, holder, create, holderId) => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", create);
    const created = { secret_id: expect.stringMatching(/^sec_/), holder_id: holderId, name: "NPM_TOKEN", ...settings, ...purpose, project_ids: holder === inProject ? null : [PRJ], has_value: true, tool: "npm", value_updated_at: new Date(T0).toISOString(), sso_region: null, account_group: holder === mine ? "default" : null, updated_by: OWNER, updated_at: new Date(T0).toISOString(), version: 1 };
    expect(item).toEqual(created);
    expect(w.encrypted).toEqual([{ value: VALUE, holder_id: holderId, secret_id: item["secret_id"] }]);
    expect((await w.read(ME, "secrets.list", holder)).items).toEqual([created]);
    expect(w.kinds()).toEqual(["NAME", "SECRET", "VALUE"]);

    const target = { ...holder, secret_id: item["secret_id"] };
    const rest = holder === inProject ? {} : { project_ids: [] };
    const changed = await w.read(ME, "secrets.update", { ...target, kind: "file", delivery: "ask", description: null, ...rest, value: "acme-next", version: 1 });
    expect(changed.item).toMatchObject({ kind: "file", delivery: "ask", description: null, has_value: true, version: 2 });
    expect(w.ciphertexts()).toEqual([[2]]);

    expect(await w.read(ME, "secrets.delete", { ...target, version: 2 })).toEqual({ ok: true, item: { secret_id: item["secret_id"] } });
    expect((await w.read(ME, "secrets.list", holder)).items).toEqual([]);
    // 暗号文も名前の行も消え、名前・消した人・時刻だけが 90 日残る
    expect(w.kinds()).toEqual(["DELETED"]);
    expect(w.table.rows("secrets")[0]).toMatchObject({ name: "NPM_TOKEN", deleted_by: OWNER, deleted_at: new Date(T0).toISOString(), expire_at: Math.floor(T0 / 1000) + 90 * 86_400 });
  });

  it("tool と value_updated_at の無い前からの行も一覧に出し、ツールは決まった名前から引く。ある行はその値を出し、変更しても消さない", async () => {
    const w = secretWorld();
    const seed = (n: number, name: string, over: Partial<SecretRow> = {}) => {
      const secret_id = `sec_${uuid(n)}` as const;
      w.table.seed("secrets", writeRow(secretCodec, { schema_version: 1, version: 1, incarnation: INC, secret_id, holder_id: TEAM, name, kind: "env", delivery: "always", project_ids: [PRJ], has_value: true, updated_by: OWNER, updated_at: "2026-12-01T00:00:00.000Z", ...over }));
      return secret_id;
    };
    seed(1, "ACME_OLD_KEY");
    seed(2, "OPENAI_API_KEY");
    // 一覧に無い ID（後の Release のツールなど）でも読める
    const written = { tool: "acme_tool", value_updated_at: "2026-12-02T00:00:00.000Z" };
    const secret_id = seed(3, "SLACK_BOT_TOKEN", written);
    expect((await w.read(ME, "secrets.list", inTeam)).items).toMatchObject([
      { name: "ACME_OLD_KEY", tool: null, value_updated_at: null },
      { name: "OPENAI_API_KEY", tool: "openai", value_updated_at: null },
      { name: "SLACK_BOT_TOKEN", ...written },
    ]);
    const changed = await w.read(ME, "secrets.update", { ...inTeam, secret_id, ...settings, delivery: "ask", project_ids: [PRJ], version: 1 });
    expect(changed.item).toMatchObject({ delivery: "ask", ...written });
    expect(w.table.rows("secrets").find((r) => r["secret_id"] === secret_id)).toMatchObject(written);
  });

  it("登録で送ったツールと、値を入れ替えた日時を行に書く。日時は、値のほかを変えても進まない", async () => {
    const w = secretWorld();
    const { description: _description, ...without } = teamSecret;
    const { item } = await w.call(ME, "secrets.create", { ...without, name: "ACME_OPENAI_KEY", tool: "openai" });
    expect(item).toMatchObject({ tool: "openai", description: null, value_updated_at: new Date(T0).toISOString() });
    const target = { ...inTeam, secret_id: item["secret_id"] };
    w.now.ms = T0 + 1000;
    const moved = await w.read(ME, "secrets.update", { ...target, delivery: "ask", version: 1 });
    expect(moved.item).toMatchObject({ value_updated_at: new Date(T0).toISOString(), updated_at: new Date(T0 + 1000).toISOString() });
    const replaced = await w.read(ME, "secrets.update", { ...target, value: "acme-next", version: 2 });
    expect(replaced.item).toMatchObject({ tool: "openai", value_updated_at: new Date(T0 + 1000).toISOString() });
    expect(secretRowOf(w)).toMatchObject({ tool: "openai", value_updated_at: new Date(T0 + 1000).toISOString() });
  });

  it.each([
    ["delivery", { delivery: "ask" }],
    ["description", { description: "読み取り用" }],
    ["project_ids", { project_ids: [] }],
    ["value", { value: "acme-next" }],
    ["kind と value", { kind: "file", value: "acme-next" }],
  ])("%s だけを送ると、送らない項目は変わらない", async (_label, sent) => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    const { value, ...shown } = { value: undefined, ...sent };
    expect((await w.read(ME, "secrets.update", { ...inTeam, secret_id: item["secret_id"], ...sent, version: 1 })).item).toEqual({ ...item, ...shown, version: 2 });
    expect(w.ciphertexts()).toEqual([[value === undefined ? 1 : 2]]);
  });

  it("値があるものの渡し方だけを変えると value_required で断り、値の無いものは変えられる", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", projectSecret);
    const target = { ...inProject, secret_id: item["secret_id"], version: 1 };
    expect(await w.read(ME, "secrets.update", { ...target, kind: "file" })).toEqual(refusal(400, "value_required"));
    expect(secretRowOf(w)).toMatchObject({ kind: "env", version: 1 });
    // 今と同じ渡し方を添えるのは、変更に当たらない
    expect(await w.read(ME, "secrets.update", { ...target, ...settings, delivery: "ask" })).toMatchObject({ ok: true });
    const { value: _value, ...without } = projectSecret;
    const { item: empty } = await w.call(ME, "secrets.create", { ...without, name: "ACME_EMPTY" });
    expect((await w.read(ME, "secrets.update", { ...inProject, secret_id: empty["secret_id"], kind: "file", version: 1 })).item).toMatchObject({ kind: "file", has_value: false });
  });

  it.each(HOLDERS)("%s の置き場で、ツールも用途も無い登録を description_required で断る", async (_label, _holder, create) => {
    const w = secretWorld();
    const { description: _description, ...without } = create;
    expect(await w.call(ME, "secrets.create", without)).toEqual(refusal(400, "description_required"));
    expect(w.table.rows("secrets")).toEqual([]);
    expect(await w.call(ME, "secrets.create", { ...without, tool: "npm" })).toMatchObject({ ok: true });
  });

  it("一覧に無いツールと、シークレットに登録しないツールでは登録できない", async () => {
    const w = secretWorld();
    for (const tool of ["acme_tool", "github", "aws_access_key"]) expect(await w.call(ME, "secrets.create", { ...teamSecret, tool })).toMatchObject({ ok: false, status: 400 });
    expect(w.table.rows("secrets")).toEqual([]);
  });

  it("値の形の用途は、登録でも変更でも description_looks_secret で断り、当たった文字をどこにも残さない", async () => {
    const w = secretWorld();
    const pasted = `ghp_${"a".repeat(20)}`;
    const refused = await w.call(ME, "secrets.create", { ...teamSecret, description: `社内のレジストリ ${pasted}` });
    expect(refused).toEqual(refusal(400, "description_looks_secret"));
    expect(w.table.rows("secrets")).toEqual([]);
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    expect(await w.read(ME, "secrets.update", { ...inTeam, secret_id: item["secret_id"], description: pasted, version: 1 })).toEqual(refusal(400, "description_looks_secret"));
    expect(secretRowOf(w)).toMatchObject({ ...purpose, version: 1 });
    expect(JSON.stringify([w.table.rows("audit"), w.table.rows("idempotency"), w.lines])).not.toContain(pasted);
  });

  it("値の無い登録は、プロジェクトの置き場だけが受け、ほかの置き場では断る", async () => {
    const w = secretWorld();
    for (const [, holder, create] of HOLDERS) {
      const { value: _value, ...without } = create;
      expect(await w.call(ME, "secrets.create", without)).toMatchObject(holder === inProject ? { ok: true, item: { has_value: false, value_updated_at: null } } : { ok: false, status: 400 });
    }
    expect(w.kinds()).toEqual(["NAME", "SECRET"]);
  });

  it("値の無いプロジェクトのシークレットを作れ、後から値を入れられる", async () => {
    const w = secretWorld();
    const { value: _value, ...without } = projectSecret;
    const { item } = await w.call(ME, "secrets.create", without);
    expect(item).toMatchObject({ has_value: false });
    expect(w.kinds()).toEqual(["NAME", "SECRET"]);
    expect((await w.read(ME, "secrets.update", { ...inProject, secret_id: item["secret_id"], ...settings, value: VALUE, version: 1 })).item).toMatchObject({ has_value: true });
    expect(w.ciphertexts()).toEqual([[1]]);
  });

  it("版が違う変更と削除は 409 version_mismatch で、何も変えない", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    const before = w.table.rows("secrets");
    const target = { ...inTeam, secret_id: item["secret_id"], version: 2 };
    expect(await w.read(ME, "secrets.update", { ...target, ...settings, project_ids: [], value: "acme-next" })).toEqual(refusal(409, "version_mismatch"));
    expect(await w.read(ME, "secrets.delete", target)).toEqual(refusal(409, "version_mismatch"));
    expect(w.table.rows("secrets")).toEqual(before);
  });

  it("同じ置き場の同じ名前は name_taken で、置き場が違えば登録でき、消した名前はまた使える", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    expect(await w.call(ME, "secrets.create", teamSecret)).toEqual(refusal(409, "name_taken"));
    expect(await w.call(ME, "secrets.create", projectSecret)).toMatchObject({ ok: true });
    await w.read(ME, "secrets.delete", { ...inTeam, secret_id: item["secret_id"], version: 1 });
    expect(await w.call(ME, "secrets.create", teamSecret)).toMatchObject({ ok: true });
  });

  it("確定の直前に同じ名前が登録されたら、読み直して name_taken にする", async () => {
    const raced = { done: false };
    const w: ReturnType<typeof secretWorld> = secretWorld(async () => {
      if (!raced.done) w.table.seed("secrets", writeRow(secretNameCodec, { schema_version: 1, incarnation: INC, secret_id: `sec_${uuid(7)}` as never, holder_id: TEAM, name: "NPM_TOKEN" }));
      raced.done = true;
      return { ciphertext: new Uint8Array([1]) };
    });
    expect(await w.call(ME, "secrets.create", teamSecret)).toEqual(refusal(409, "name_taken"));
    expect(w.kinds()).toEqual(["NAME"]);
  });

  it("変更の確定の直前に席を失ったら、行も暗号文も変えずに断る（現状固定）", async () => {
    let leave = async () => {};
    const w = secretWorld(async () => {
      await leave();
      return { ciphertext: new Uint8Array([1]) };
    });
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    const before = w.table.rows("secrets");
    leave = () => w.unseat(TEAM, OWNER);
    expect(await w.read(ME, "secrets.update", { ...inTeam, secret_id: item["secret_id"], delivery: "ask", value: "acme-next", version: 1 })).toEqual(refusal(404, "not_found"));
    expect(w.table.rows("secrets")).toEqual(before);
  });

  it.each(["PATH", "LD_PRELOAD", "GIT_DIR", "NDF_HOME", "GH_TOKEN", "ANTHROPIC_API_KEY", "NODE_OPTIONS"])("予約の名前 %s は name_not_allowed", async (name) => {
    const w = secretWorld();
    expect(await w.call(ME, "secrets.create", { ...teamSecret, name })).toEqual(refusal(400, "name_not_allowed"));
  });

  it("登録で選べるツールの名前は、どれも断られない", async () => {
    const w = secretWorld();
    const names = SECRET_TOOLS.flatMap((tool) => ("names" in tool ? tool.names : []));
    for (const name of names) expect(await w.call(ME, "secrets.create", { ...userSecret, name })).toMatchObject({ ok: true, item: { name } });
    expect(names).toContain("AWS_CONFIG_FILE");
  });

  it("長く使えるクラウドのキーは、名前でも中身でも断る", async () => {
    const w = secretWorld();
    const account = JSON.stringify({ type: "service_account", project_id: "acme" });
    expect(await w.call(ME, "secrets.create", { ...teamSecret, name: "AWS_ACCESS_KEY_ID" })).toEqual(refusal(400, "cloud_key_not_allowed"));
    expect(await w.call(ME, "secrets.create", { ...teamSecret, kind: "file", value: account })).toEqual(refusal(400, "cloud_key_not_allowed"));
    expect(w.encrypted).toEqual([]);
  });

  it("値の上限 32,768 は文字でなくバイトで数える", async () => {
    const w = secretWorld();
    expect(await w.call(ME, "secrets.create", { ...teamSecret, value: "あ".repeat(10_923) })).toEqual({ ...refusal(400, "value_too_long"), capacity: { now: 32_769, limit: 32_768, unit: "bytes", reduce: "shrink" } });
    expect(await w.call(ME, "secrets.create", { ...teamSecret, value: "a".repeat(32_768) })).toMatchObject({ ok: true });
  });

  it("英数字だけで上限を超える値は、登録も変更も今の値・上限・減らし方を付けて断り、上限ちょうどは通す。断った値は応答にも記録にも出ない", async () => {
    const w = secretWorld();
    const tooLong = "acme".repeat(8_192) + "x";
    const tooLongRefusal = { ...refusal(400, "value_too_long"), capacity: { now: 32_769, limit: 32_768, unit: "bytes", reduce: "shrink" } };
    const refusedCreate = await w.call(ME, "secrets.create", { ...teamSecret, value: tooLong });
    expect(refusedCreate).toEqual(tooLongRefusal);
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    const target = { ...inTeam, secret_id: item["secret_id"], version: 1 };
    const refusedUpdate = await w.read(ME, "secrets.update", { ...target, value: tooLong });
    expect(refusedUpdate).toEqual(tooLongRefusal);
    expect(w.encrypted.map(({ value }) => value)).toEqual([VALUE]);
    expect(w.lines.length).toBeGreaterThan(0);
    const seen = JSON.stringify([refusedCreate, refusedUpdate, w.table.rows("audit"), w.table.rows("idempotency"), w.lines]);
    expect(seen).not.toContain("acmeacme");
    expect(await w.read(ME, "secrets.update", { ...target, value: "a".repeat(32_768) })).toMatchObject({ ok: true });
  });

  it.each([
    ["空の値", ""],
    ["NUL を含む値", "acme\u0000value"],
    ["異常に大きい値", "a".repeat(1_048_577)],
  ])("%s は、登録も変更も入力の形の誤りで断る", async (_label, value) => {
    const w = secretWorld();
    expect(await w.call(ME, "secrets.create", { ...teamSecret, value })).toMatchObject(refusal(400, "item_invalid"));
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    expect(await w.read(ME, "secrets.update", { ...inTeam, secret_id: item["secret_id"], version: 1, value })).toMatchObject(refusal(400, "item_invalid"));
  });

  it("4 KB を超える値の暗号文だけを版 2 の行に包んだ印つきで置き、4 KB 以下へ変えると版 1 の行に戻す", async () => {
    const w = secretWorld();
    const valueRow = () => w.table.rows("secrets").find((r) => String(r["sk"]).startsWith("VALUE#"))!;
    const { item } = await w.call(ME, "secrets.create", { ...teamSecret, value: "a".repeat(4_096) });
    expect(valueRow()).toMatchObject({ schema_version: 1 });
    expect(valueRow()).not.toHaveProperty("envelope");
    const target = { ...inTeam, secret_id: item["secret_id"], ...settings, project_ids: [PRJ] };
    await w.read(ME, "secrets.update", { ...target, value: "a".repeat(4_097), version: 1 });
    expect(valueRow()).toMatchObject({ schema_version: 2, envelope: "esdk" });
    await w.read(ME, "secrets.update", { ...target, value: "acme-short", version: 2 });
    expect(valueRow()).toMatchObject({ schema_version: 1 });
    expect(valueRow()).not.toHaveProperty("envelope");
  });

  it("2 つのログインのどちらからでも、同じ利用者のシークレットを読み書きできる", async () => {
    const w = secretWorld();
    w.table.seed("users", writeRow(cognitoSubjectCodec, { schema_version: 1, version: 1, incarnation: INC, cognito_sub: "sub-second", cognito_username: "github_second", idp: "github", subject: "second", user_id: OWNER, bound_auth_time: "2026-12-01T00:00:00.000Z" }));
    const second = { ...ME, cognitoSub: "sub-second", sessionId: "session-2" } as Principal;
    const { item } = await w.call(ME, "secrets.create", userSecret);
    expect(await w.names(second, mine)).toEqual(["NPM_TOKEN"]);
    expect(await w.read(second, "secrets.delete", { ...mine, secret_id: item["secret_id"], version: 1 })).toMatchObject({ ok: true });
  });
});

describe("AWS の開始 URL とリージョンの 2 つでの登録", () => {
  const START_URL = "https://acme-hidden.awsapps.example/start";
  const aws = { name: "AWS_CONFIG_FILE", kind: "file", delivery: "always", tool: "aws_sso", value: { start_url: START_URL, region: "us-west-2" } };
  const PLACES = [["利用者", { ...mine, project_ids: [PRJ] }, mine], ["プロジェクト", inProject, inProject], ["チーム", { ...inTeam, project_ids: [PRJ] }, inTeam]] as const;

  it.each(PLACES)("%s の置き場に登録でき、開始 URL だけを暗号化し、リージョンは一覧に返す", async (_label, place, holder) => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", { ...place, ...aws });
    expect(item).toMatchObject({ name: "AWS_CONFIG_FILE", kind: "file", tool: "aws_sso", has_value: true, sso_region: "us-west-2", value_updated_at: new Date(T0).toISOString() });
    expect(w.encrypted.map(({ value }) => value)).toEqual([START_URL]);
    expect((await w.read(ME, "secrets.list", holder)).items).toEqual([item]);
  });

  it("開始 URL とリージョンを 1 つずつ変えられ、送らない方は変わらない。値を入れ替えた日時は、どちらでも進む", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", { ...inProject, ...aws });
    const target = { ...inProject, secret_id: item["secret_id"] };
    w.now.ms = T0 + 1000;
    const region = await w.read(ME, "secrets.update", { ...target, value: { region: "eu-west-1" }, version: 1 });
    expect(region.item).toMatchObject({ sso_region: "eu-west-1", value_updated_at: new Date(T0 + 1000).toISOString(), version: 2 });
    expect(w.ciphertexts()).toEqual([[1]]);
    w.now.ms = T0 + 2000;
    const url = await w.read(ME, "secrets.update", { ...target, value: { start_url: "https://acme-next.awsapps.example/start" }, version: 2 });
    expect(url.item).toMatchObject({ sso_region: "eu-west-1", value_updated_at: new Date(T0 + 2000).toISOString(), version: 3 });
    expect(w.ciphertexts()).toEqual([[2]]);
    // 値のほかを変えても、リージョンは残る
    expect((await w.read(ME, "secrets.update", { ...target, delivery: "ask", version: 3 })).item).toMatchObject({ sso_region: "eu-west-1", delivery: "ask" });
  });

  it("貼った設定ファイルは片方だけでは変えられず、2 つを送れば組に、設定ファイルを送れば貼った形に替わる", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", { ...inProject, ...aws, value: "[profile acme]" });
    expect(item).toMatchObject({ sso_region: null });
    const target = { ...inProject, secret_id: item["secret_id"] };
    for (const value of [{ region: "eu-west-1" }, { start_url: START_URL }]) expect(await w.read(ME, "secrets.update", { ...target, value, version: 1 })).toEqual(refusal(400, "value_required"));
    expect((await w.read(ME, "secrets.update", { ...target, value: aws.value, version: 1 })).item).toMatchObject({ sso_region: "us-west-2" });
    expect((await w.read(ME, "secrets.update", { ...target, value: "[profile acme]", version: 2 })).item).toMatchObject({ sso_region: null });
    expect(secretRowOf(w)).not.toHaveProperty("sso_region");
    expect(w.encrypted.map(({ value }) => value)).toEqual(["[profile acme]", START_URL, "[profile acme]"]);
  });

  it("値と渡し方を一緒に変えるときは、変えた後の渡し方で値を確かめる（現状固定）", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", { ...inTeam, project_ids: [PRJ], ...aws });
    expect(await w.read(ME, "secrets.update", { ...inTeam, secret_id: item["secret_id"], kind: "env", value: aws.value, version: 1 })).toEqual(refusal(400, "item_invalid"));
  });

  it("値の無い登録に、後から 2 つの値を入れられる", async () => {
    const w = secretWorld();
    const { value: _value, ...without } = aws;
    const { item } = await w.call(ME, "secrets.create", { ...inProject, ...without });
    expect((await w.read(ME, "secrets.update", { ...inProject, secret_id: item["secret_id"], value: aws.value, version: 1 })).item).toMatchObject({ has_value: true, sso_region: "us-west-2" });
    expect(w.ciphertexts()).toEqual([[1]]);
  });

  it.each([
    ["https でない開始 URL", { value: { ...aws.value, start_url: "http://acme-hidden.awsapps.example/start" } }],
    ["改行で別の行を足す開始 URL", { value: { ...aws.value, start_url: `${START_URL}\ncredential_process = acme` } }],
    ["形の違うリージョン", { value: { ...aws.value, region: "us-west-2\n[default]" } }],
    ["片方だけ", { value: { start_url: START_URL } }],
    ["ほかの名前", { name: "ACME_CONFIG" }],
    ["環境変数で渡す形", { kind: "env" }],
  ])("%s では登録せず、開始 URL をどこにも残さない", async (_label, over) => {
    const w = secretWorld();
    const refused = await w.call(ME, "secrets.create", { ...inProject, ...aws, ...over });
    expect(refused).toMatchObject(refusal(400, "item_invalid"));
    expect(w.table.rows("secrets")).toEqual([]);
    expect(JSON.stringify([refused, w.table.rows("audit"), w.table.rows("idempotency"), w.lines])).not.toContain("acme-hidden");
  });

  it("登録と変更の応答・操作の記録・冪等の記録・表・ログに、開始 URL もその SHA-256 も出ない", async () => {
    const w = secretWorld();
    const created = await w.call(ME, "secrets.create", { ...inTeam, project_ids: [PRJ], ...aws });
    const updated = await w.read(ME, "secrets.update", { ...inTeam, secret_id: created.item["secret_id"], value: { start_url: START_URL }, version: 1 });
    expect(updated).toMatchObject({ ok: true });
    expect([w.table.rows("audit").length > 0, w.table.rows("idempotency").length, w.lines.length > 0]).toEqual([true, 1, true]);
    const seen = JSON.stringify([created, updated, (["secrets", "audit", "idempotency"] as const).flatMap((name) => w.table.rows(name)), w.lines]);
    const digest = createHash("sha256").update(START_URL).digest();
    for (const trace of ["acme-hidden", digest.toString("hex"), digest.toString("base64")]) expect(seen).not.toContain(trace);
  });
});

describe("シークレットを見られる人", () => {
  it("メンバーはチームとプロジェクトの名前を見られるが、登録も変更も削除もできない", async () => {
    const w = secretWorld();
    for (const [holder, create] of [[inTeam, teamSecret], [inProject, projectSecret]] as const) {
      const { item } = await w.call(ME, "secrets.create", create);
      const target = { ...holder, secret_id: item["secret_id"], version: 1 };
      expect(await w.names(HIM, holder)).toEqual(["NPM_TOKEN"]);
      expect(await w.call(HIM, "secrets.create", { ...create, name: "OTHER" })).toEqual(refusal(403, "role_insufficient"));
      expect(await w.read(HIM, "secrets.update", { ...target, ...settings, ...(holder === inTeam ? { project_ids: [] } : {}) })).toEqual(refusal(403, "role_insufficient"));
      expect(await w.read(HIM, "secrets.delete", target)).toEqual(refusal(403, "role_insufficient"));
    }
  });

  it("ほかのチームの人と、席を外された人には、チームとプロジェクトのシークレットが 404 になる", async () => {
    const w = secretWorld();
    await w.call(ME, "secrets.create", teamSecret);
    const { item } = await w.call(ME, "secrets.create", projectSecret);
    const key = seatKey({ team_id: TEAM, user_id: MEMBER } as never);
    await w.db.transactWrite([{ op: "delete", table: "teams", key, condition: { kind: "exists", path: "pk" } } as never]);
    for (const person of [OUT, HIM]) {
      for (const holder of [inTeam, inProject]) expect(await w.read(person, "secrets.list", holder)).toEqual(refusal(404, "not_found"));
      expect(await w.read(person, "secrets.delete", { ...inProject, secret_id: item["secret_id"], version: 1 })).toEqual(refusal(404, "not_found"));
    }
  });

  it("ほかの人の利用者のシークレットは一覧に出ず、ID を知っていても変更も削除もできない", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", userSecret);
    expect(await w.names(HIM, mine)).toEqual([]);
    expect(await w.read(HIM, "secrets.delete", { ...mine, secret_id: item["secret_id"], version: 1 })).toEqual(refusal(404, "not_found"));
  });

  it("委任は、利用者の置き場の一覧を見られず、どの置き場にも書けない", async () => {
    const w = secretWorld();
    await w.call(ME, "secrets.create", userSecret);
    const agent = delegation(OWNER);
    expect(await w.read(agent, "secrets.list", mine)).toEqual(refusal(404, "not_found"));
    for (const [, , create] of HOLDERS) expect(await w.call(agent, "secrets.create", create)).toMatchObject({ status: 403 });
    expect(w.kinds()).toEqual(["NAME", "SECRET", "VALUE"]);
  });

  it("見えないプロジェクトと、ほかのチームのプロジェクトは渡す先に選べない", async () => {
    const w = secretWorld();
    expect(await w.call(ME, "secrets.create", { ...userSecret, project_ids: [PRJ, OTHER_PRJ] })).toEqual(refusal(404, "not_found"));
    expect(await w.call(ME, "secrets.create", { ...teamSecret, project_ids: [OTHER_PRJ] })).toEqual(refusal(404, "not_found"));
    expect(w.table.rows("secrets")).toEqual([]);
  });

  it("プロジェクトを移すと前のチームのシークレットは見えず、移した先のチームは同じ名前を登録できる", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", projectSecret);
    const { item: shared } = await w.call(ME, "secrets.create", teamSecret);
    w.project(PRJ, OTHER_TEAM);
    expect(await w.names(OUT, inProject)).toEqual([]);
    expect(await w.read(OUT, "secrets.delete", { ...inProject, secret_id: item["secret_id"], version: 1 })).toEqual(refusal(404, "not_found"));
    expect(await w.call(OUT, "secrets.create", projectSecret)).toMatchObject({ ok: true });
    expect(await w.names(OUT, inProject)).toEqual(["NPM_TOKEN"]);
    // チームの置き場のシークレットは残り、渡す先からは移したプロジェクトが外れて見える
    expect((await w.read(ME, "secrets.list", inTeam)).items).toEqual([{ ...shared, project_ids: [] }]);
  });

  it.each([
    ["利用者", mine, userSecret],
    ["チーム", inTeam, teamSecret],
  ])("%s の置き場で、今選べないプロジェクトは、送らないときも、足す・外す・元に戻すときも行に残り、応答には出ない", async (_label, holder, create) => {
    const w = secretWorld();
    const SECOND = id("prj", 0x77);
    w.project(SECOND, TEAM);
    const { item } = await w.call(ME, "secrets.create", { ...create, project_ids: [PRJ, SECOND] });
    // SECOND をほかのチームへ移し、本人から見えなくする
    w.project(SECOND, OTHER_TEAM);
    let version = 1;
    const update = async (sent: object) => (await w.read(ME, "secrets.update", { ...holder, secret_id: item["secret_id"], ...sent, version: version++ })).item["project_ids"];
    const stored = () => [...(secretRowOf(w)["project_ids"] as string[])].sort();
    expect(await update({ delivery: "ask" })).toEqual([PRJ]);
    expect(stored()).toEqual([PRJ, SECOND].sort());
    // 外す
    expect(await update({ project_ids: [] })).toEqual([]);
    expect(stored()).toEqual([SECOND]);
    // 元に戻す（足す）
    expect(await update({ project_ids: [PRJ] })).toEqual([PRJ]);
    expect(stored()).toEqual([PRJ, SECOND].sort());
    // 見えないものを送れば、残っているものでも断る
    expect(await w.read(ME, "secrets.update", { ...holder, secret_id: item["secret_id"], project_ids: [PRJ, SECOND], version })).toEqual(refusal(404, "not_found"));
    expect(stored()).toEqual([PRJ, SECOND].sort());
    // また見えるようになれば、応答に出る
    w.project(SECOND, TEAM);
    expect([...((await w.read(ME, "secrets.list", holder)).items[0]!["project_ids"] as string[])].sort()).toEqual([PRJ, SECOND].sort());
  });
});

describe("シークレットの値を残さない", () => {
  it("応答・操作の記録・冪等の記録・表・ログに、値も値の SHA-256 も出ない", async () => {
    const w = secretWorld();
    const created = await w.call(ME, "secrets.create", teamSecret);
    const target = { ...inTeam, secret_id: created.item["secret_id"], ...settings, project_ids: [PRJ] };
    const updated = await w.read(ME, "secrets.update", { ...target, value: VALUE, version: 1 });
    const refused = await w.read(ME, "secrets.update", { ...target, value: VALUE, version: 1 });
    expect(refused).toEqual(refusal(409, "version_mismatch"));
    const stored = (["secrets", "audit", "idempotency"] as const).flatMap((name) => w.table.rows(name));
    // 照らす行が実際にあることも確かめる
    expect(w.table.rows("audit").length).toBeGreaterThan(0);
    expect(w.table.rows("idempotency")).toHaveLength(1);
    expect(w.lines.length).toBeGreaterThan(0);
    const seen = JSON.stringify([created, updated, refused, stored, w.lines]);
    const digest = createHash("sha256").update(VALUE).digest();
    for (const trace of [VALUE, digest.toString("hex"), digest.toString("base64"), Buffer.from(VALUE).toString("base64")]) expect(seen).not.toContain(trace);
  });

  it("冪等の記録の指紋は値によらず、同じ鍵の送り直しは 1 回目の結果を返して 2 件目を作らない", async () => {
    const w = secretWorld();
    const keyed = { ...teamSecret, idempotency_key: uuid(0x99) };
    const first = await w.read(ME, "secrets.create", keyed);
    expect(await w.read(ME, "secrets.create", { ...keyed, value: "acme-other" })).toEqual(first);
    // 値のほかが違えば、鍵の使い回しとして断る
    expect(await w.read(ME, "secrets.create", { ...keyed, delivery: "ask" })).toEqual(refusal(422, "idempotency_key_reused"));
    expect(w.encrypted).toHaveLength(1);
  });

  it("作った操作の記録に、作ったシークレットの ID が残り、名前は残らない", async () => {
    const w = secretWorld();
    const { item } = await w.call(ME, "secrets.create", teamSecret);
    const audits = w.table.rows("audit").filter((r) => r["operation"] === "secrets.create");
    expect(audits.some((r) => (r["target_ids"] as string[]).includes(String(item["secret_id"])))).toBe(true);
    expect(JSON.stringify(audits)).not.toContain("NPM_TOKEN");
  });

  it("暗号化が失敗したら 503 で、シークレットの行を何も書かない", async () => {
    const w = secretWorld(async () => {
      throw new Error("KMSInternalException");
    });
    expect(await w.call(ME, "secrets.create", teamSecret)).toMatchObject({ status: 503 });
    expect(w.table.rows("secrets")).toEqual([]);
    expect(w.lines.join("\n")).not.toContain(VALUE);
  });

  it("値を、用途と置き場とシークレットの ID の文脈つきで、専用の鍵で暗号化する", async () => {
    const sent: EncryptCommand["input"][] = [];
    const client = { send: async (command: EncryptCommand) => (sent.push(command.input), { CiphertextBlob: new Uint8Array([9]) }) };
    const ref = { holder_id: id("team", 1), secret_id: `sec_${uuid(1)}` };
    expect(await createSecretEncryptor("acme-key", client as never)(VALUE, ref)).toEqual({ ciphertext: new Uint8Array([9]) });
    expect(sent).toEqual([{ KeyId: "acme-key", Plaintext: Buffer.from(VALUE), EncryptionContext: { purpose: "secret", ...ref } }]);
    // 鍵の設定が無ければ、平文のまま置かずに投げる
    await expect(createSecretEncryptor(undefined, client as never)(VALUE, ref)).rejects.toThrow("鍵の設定が無い");
  });
});
