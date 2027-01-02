import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { sessionQueueCodec } from "@nd-factory/contracts/rows/local";
import { noticeWidth } from "@nd-factory/contracts/notice-text";
import { noticeCodec, type NoticeRow, type StorageNoticeFacts } from "@nd-factory/contracts/rows/notices";
import { storageNoticeText } from "@nd-factory/contracts/storage-alerts";
import { globalFlagCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { dispatch } from "@nd-factory/core/dispatch";
import { idEpochMs, newId } from "@nd-factory/core/ids";
import { createLogger } from "@nd-factory/core/log";
import type { DynamoDBStreamEvent } from "aws-lambda";
import { generateVAPIDKeys } from "web-push";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import { createNotifyHandler } from "../../src/entries/notify-fn.ts";
import { deliverDigests, digestDue } from "../../src/modules/notices/digest.ts";
import { createSender } from "../../src/modules/notices/send.ts";
import { createGithubApp, type GithubApp } from "../../src/modules/projects/github-app.ts";
import { FLAG_CACHE_MS, featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { slackPlain } from "../../src/modules/notices/text.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// 人を待つものができてから、登録した通知先に届くまで。振り分け・本物のハンドラー・送る関数を偽の表の上で動かし、外への要求だけを差し替える

const ORIGIN = "https://app.example.com";
// 秘密の形の見本をそのまま書かない
const SLACK_URL = ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/");
const VAPID = generateVAPIDKeys();
const ISSUE_TITLE = "社外に出せない課題の題";
// 設定が切の Slack に届く、要求の承認の題と本文
const TEXT_OFF = `${slackPlain("承認: この内容で作るか")}\n承認するまで、作り始めません。開くと、内容を読んで答えられます。（#12）`;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

// この端末の購読。受けた暗号文をブラウザーと同じに解く（RFC 8291・8188）
function device() {
  const ecdh = createECDH("prime256v1");
  const publicKey = ecdh.generateKeys();
  const auth = randomBytes(16);
  const hkdf = (salt: Buffer, key: Buffer, info: Buffer, length: number) => Buffer.from(hkdfSync("sha256", key, salt, info, length));
  return {
    item: { kind: "web_push", endpoint: "https://fcm.googleapis.com/fcm/send/acme-device", p256dh: publicKey.toString("base64url"), auth: auth.toString("base64url") },
    open(body: Buffer): unknown {
      const salt = body.subarray(0, 16);
      const sender = body.subarray(21, 21 + body.readUInt8(20));
      const ikm = hkdf(auth, ecdh.computeSecret(sender), Buffer.concat([Buffer.from("WebPush: info\0"), publicKey, sender]), 32);
      const sealed = body.subarray(21 + sender.length);
      const decipher = createDecipheriv("aes-128-gcm", hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16), hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12));
      decipher.setAuthTag(sealed.subarray(-16));
      const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
      return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
    },
  };
}

type Sent = { readonly url: string; readonly headers: Headers; readonly body: Buffer };

function setup(realGithub?: GithubApp) {
  const secrets = new Map<string, string>();
  const sent: Sent[] = [];
  const status = { push: 201, slack: 200, down: false };
  const clock = createClock();
  const lines: string[] = [];
  const log = createLogger({ request_id: "-", fn: "test", endpoint: "user" }, (line) => lines.push(JSON.stringify(line)));
  const send = createSender({
    secret: async (name) => (name === "acme-vapid" ? VAPID.privateKey : (secrets.get(name) ?? Promise.reject(new Error("器が無い")))),
    vapid: { publicKey: VAPID.publicKey, privateKeyId: "acme-vapid" },
    webOrigin: ORIGIN,
    outbound: {
      log,
      clock,
      fetch: async (request) => {
        if (status.down) throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
        sent.push({ url: request.url, headers: request.headers, body: Buffer.from(await request.arrayBuffer()) });
        return new Response(null, { status: request.url.startsWith("https://hooks.slack.com") ? status.slack : status.push });
      },
    },
  });
  // Issue 12 の PR 80 の今の先頭と CI。既定は資料と同じ先頭で CI が通ったもの（人が今答えられる）
  const pull: { head_sha: string; ci: "success" | "failure" | "pending" | "none" } = { head_sha: HEAD, ci: "success" };
  const pullRequest = vi.fn(async () => ({ ...pull, changed_files: 1, changed_lines: 1 }));
  // Issue 12 の今の題。null は読めない（閉じた Issue など）
  const issue: { title: string | null } = { title: null };
  const openIssue = async () => (issue.title === null ? null : { title: issue.title });
  const github = realGithub ?? ({ pullRequest, openIssue } as unknown as GithubApp);
  const w = world({
    github,
    notices: { send, secrets: { put: async (name, value) => void secrets.set(name, value), remove: async (name) => void secrets.delete(name) } },
  });
  const flags = featureFlagsOf(w.db, w.clock, log);
  const rows = (head = "NOTICE#") => w.table.rows("notices").filter((r) => String(r["sk"]).startsWith(head));
  const add = (item: object, who = OWNER) => w.call(human(who), "notification_targets.create", item);
  const slack = (who = OWNER) => add({ kind: "slack", webhook_url: SLACK_URL }, who);
  // 表のストリームが行ごとに 1 回起こす
  const deliver = () =>
    createNotifyHandler(() => ({ db: w.db, github, clock: createClock(() => w.now.ms), log, send, flags, webOrigin: ORIGIN }))({
      Records: w.table.rows("notices").map((r) => ({ eventName: "INSERT", dynamodb: { Keys: { pk: { S: r["pk"] }, sk: { S: r["sk"] } } } })),
    } as DynamoDBStreamEvent);
  // Issue 12 が要求の承認で止まり、マシンが承認の依頼を作る
  const requestApproval = async (machineId = MCH, owner = OWNER, more: { step?: string; pr?: number | null; material?: object; digest?: string; reask?: string | null } = {}) => {
    w.session({ machine_id: machineId });
    const material = { ...more.material, summary: ISSUE_TITLE, design_review: { skipped: null, rounds: 1, findings: [] }, diff: "", merge: { pulls: [], head: HEAD.slice(0, 8), into: null, deploys_checked: [], risks: [], reask: more.reask ?? null }, unknown_fields: [], truncated: [] };
    const request = { container_id: SES, repository: "acme/web", issue: 12, pr: more.pr === undefined ? 80 : more.pr, step: more.step ?? "approve_requirement", what: ISSUE_TITLE, digest: more.digest ?? "a".repeat(64), material };
    const recorded = await w.requestApproval(request, machineId, owner);
    return { recorded, again: () => w.requestApproval(request, machineId, owner) };
  };
  // 定期の関数の 1 回（まとめて受け取る通知先へ、待たせた通知を送る）
  const digest = () => deliverDigests({ db: w.db, github, clock: createClock(() => w.now.ms), log, send, flags, webOrigin: ORIGIN });
  const leave = (user: string) => w.db.transactWrite([{ table: "teams", op: "delete", key: { pk: `TEAM#${TEAM}`, sk: `SEAT#${user}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
  return { w, pull, issue, pullReads: () => pullRequest.mock.calls.length, secrets, sent, status, lines, rows, add, slack, deliver, digest, requestApproval, leave };
}

// ID を 1 つ作り、その ID の時刻から始める。ID の単調性の状態はモジュールに 1 つあるため、世界を作り直して時計を戻すと、
// 通知の ID の時刻だけが前のテストの時刻に残り、本番の 1 つの実行環境では起きない長さだけ発生の時刻より進む
function setupLater() {
  const s = setup();
  s.w.now.ms = idEpochMs(newId("ntc", s.w.clock));
  return s;
}

describe("コネクタの認証の依頼の通知（#4297）", () => {
  const ask = (s: ReturnType<typeof setup>, connector: string) =>
    s.w.table.seed("notices", writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id: `ntc_${uuid(0x4297)}`, user_id: OWNER, kind: "connector_auth", target_id: `car_${uuid(0x4297)}`, connector, occurred_at: new Date(s.w.now.ms).toISOString(), deliveries: {} }));

  it("まとめて受け取る通知先にも待たせずに送り、押すと認証できる設定を開く。Slack には、詳しい内容を出すときだけ種類の名前を載せる。通知の一覧には並べない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    const slack = await s.slack();
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack.item["destination_id"], digest: true }, false);
    ask(s, "notion");
    await s.deliver();
    // 文は docs/nd-factory/connector-auth-requests.md の「知らせと片付け」
    expect(phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer)).toEqual({ title: "認証: Notion の認証が必要です", body: "認証するまで、待っている作業は進みません。", url: `${ORIGIN}/me?item=plugins`, tag: `car_${uuid(0x4297)}`, kind: "connector_auth" });
    const posted = String(s.sent.find((r) => r.url === SLACK_URL)?.body);
    expect(posted).toContain("コネクタの認証が必要です");
    expect(posted).not.toContain("Notion");
    expect(await s.w.read(human(OWNER), "notices.list", {})).toMatchObject({ ok: true, items: [] });
  });

  it("自分で足したコネクタは、ID もつなぐ先も載せない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    ask(s, "custom_abc123");
    await s.deliver();
    expect(phone.open(s.sent[0]?.body as Buffer)).toMatchObject({ title: "認証: コネクタの認証が必要です" });
  });
});

describe("所有PC のストレージの通知（#1763）", () => {
  const FACTS: StorageNoticeFacts = { notice: "stop", machine_name: "acme-pc", free_bytes: 3_000_000_000, forecast_seconds: null, top: [{ name: "outside", bytes: 300_000_000_000 }] };
  const seedStorageNotice = (s: ReturnType<typeof setup>, notice: NonNullable<NoticeRow["storage"]>["notice"] = FACTS.notice) =>
    s.w.table.seed("notices", writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id: `ntc_${uuid(0x5701)}`, user_id: OWNER, kind: "storage", target_id: MCH, storage: { ...FACTS, notice }, occurred_at: new Date(s.w.now.ms).toISOString(), deliveries: {} }));

  it("フロントとの食い違いの通知も、待たせずに送り、押すと所有PC を開く。通知の一覧には並べない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    const slack = await s.slack();
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack.item["destination_id"], digest: true }, false);
    s.w.table.seed("notices", writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id: `ntc_${uuid(0x5702)}`, user_id: OWNER, kind: "front", target_id: MCH, front: { machine_name: "acme-pc", kinds: ["offline"] }, occurred_at: new Date(s.w.now.ms).toISOString(), deliveries: {} }));
    await s.deliver();
    expect(phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer)).toMatchObject({ title: "PC がつながっていません: acme-pc", url: `${ORIGIN}/me/machines?machine=${MCH}&notice=ntc_${uuid(0x5702)}`, tag: MCH, kind: "front" });
    expect(s.sent.some((r) => r.url === SLACK_URL)).toBe(true);
    expect(await s.w.read(human(OWNER), "notices.list", {})).toMatchObject({ ok: true, items: [] });
  });

  it("まとめて受け取る通知先にも待たせずに送り、Web Push と Slack に同じ文を出し、押すと所有PC を開く。通知の一覧には並べない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    const slack = await s.slack();
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack.item["destination_id"], digest: true }, false);
    seedStorageNotice(s);
    await s.deliver();
    const text = storageNoticeText(FACTS, "ja");
    const url = `${ORIGIN}/me/machines?machine=${MCH}&notice=ntc_${uuid(0x5701)}`;
    expect(phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer)).toEqual({ title: "空き不足で新しい作業を停止: acme-pc", body: text.body, url, tag: MCH, kind: "storage" });
    expect(JSON.parse(s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "")).toEqual({ text: `${slackPlain(text.title)}\n${slackPlain(text.body)}\n${url}` });
    expect(Object.values(s.rows()[0]?.["deliveries"] as object)).toEqual([{ state: "sent", attempts: 1 }, { state: "sent", attempts: 1 }]);
    expect(await s.w.read(human(OWNER), "notices.list", {})).toMatchObject({ ok: true, items: [] });
  });

  it("前の版が書いた macOS の許可の案内の行は、送らず、通知の一覧の読み取りも止めない（#1912）", async () => {
    const s = setup();
    await s.add(device().item);
    seedStorageNotice(s, "docker_settings_blocked");
    await s.deliver();
    expect(s.sent).toEqual([]);
    expect(await s.w.read(human(OWNER), "notices.list", {})).toMatchObject({ ok: true, items: [] });
  });
});

describe("確かめの依頼の通知（#3514）", () => {
  const MINUTE = 60_000;
  /** 端末の種類ごとの通知先を足す。device を省くと、種類の無い前からの通知先になる */
  const addDevice = async (s: ReturnType<typeof setup>, name: string, kind?: "phone" | "tablet" | "pc") => {
    const own = device();
    const endpoint = `${own.item.endpoint}-${name}`;
    const { item } = await s.add({ ...own.item, endpoint, show_details: true, ...(kind === undefined ? {} : { device: kind }) });
    return { id: item["destination_id"] as string, endpoint, open: own.open };
  };
  const ask = (s: ReturnType<typeof setup>, n: number) =>
    s.w.table.seed("notices", writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id: `ntc_${uuid(0x3514 + n)}`, user_id: OWNER, kind: "mfa_request", target_id: OWNER, occurred_at: new Date(s.w.now.ms).toISOString(), deliveries: {} }));

  it("スマートフォンとタブレットの Web Push のすべてに、まとめて受け取る設定でも待たせずに送る。PC・種類の無い通知先・Slack には送らない", async () => {
    const s = setup();
    const phone = await addDevice(s, "phone", "phone");
    const tablet = await addDevice(s, "tablet", "tablet");
    await addDevice(s, "pc", "pc");
    await addDevice(s, "old");
    await s.slack();
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: phone.id, digest: true }, false);
    ask(s, 0);
    await s.deliver();
    expect(s.sent.map((r) => r.url).sort()).toEqual([phone.endpoint, tablet.endpoint].sort());
    expect(s.rows()[0]?.["deliveries"]).toEqual({ [phone.id]: { state: "sent", attempts: 1 }, [tablet.id]: { state: "sent", attempts: 1 } });
    expect(await s.w.read(human(OWNER), "notices.list", {})).toMatchObject({ ok: true, items: [] });
  });

  it("詳しい内容を出す通知先でも、決まった文だけを送る。操作・シークレットの名前と値・番号を入れない", async () => {
    const s = setup();
    const phone = await addDevice(s, "phone", "phone");
    ask(s, 0);
    await s.deliver();
    // 文は docs/nd-factory/mfa-phone.md の「知らせる先」。ほかの項目が増えても落ちるよう、全体を比べる
    expect(phone.open(s.sent[0]?.body as Buffer)).toEqual({ title: "PC の操作を確かめてください", body: "開いて、PC に出ている番号を入れてください", url: `${ORIGIN}/?mfa=phone`, tag: "mfa-request", kind: "mfa_request" });
  });

  it("配信の側に 5 分で捨てさせ、できてから 5 分を過ぎた依頼は送らない", async () => {
    const s = setup();
    await addDevice(s, "phone", "phone");
    ask(s, 0);
    s.w.now.ms += 5 * MINUTE;
    await s.deliver();
    expect(s.sent.map((r) => r.headers.get("ttl"))).toEqual(["300"]);
    ask(s, 1);
    s.w.now.ms += 5 * MINUTE + 1;
    await s.deliver();
    expect(s.sent).toHaveLength(1);
  });

  it("次の依頼の通知は、前の依頼の通知と同じ印で送り、端末で置き換える", async () => {
    const s = setup();
    const phone = await addDevice(s, "phone", "phone");
    ask(s, 0);
    await s.deliver();
    ask(s, 1);
    await s.deliver();
    const tags = s.sent.map((r) => (phone.open(r.body) as { tag: string }).tag);
    expect(tags).toHaveLength(2);
    expect(new Set(tags).size).toBe(1);
  });
});

describe("人を待つものを知らせる（S5-1）", () => {
  it("承認の依頼ができると、始めた人の Web Push と Slack に届き、URL は承認のページを指す", async () => {
    const s = setup();
    const phone = device();
    expect(await s.add(phone.item)).toMatchObject({ ok: true });
    expect(await s.slack()).toMatchObject({ ok: true });
    const { recorded, again } = await s.requestApproval();
    expect(recorded).toBe("recorded");
    const [notice] = s.rows();
    expect(notice).toMatchObject({ user_id: OWNER, kind: "approval", project_id: PRJ });
    await s.deliver();

    // 開く先は「承認待ち・問い合わせ」のその行の詳細（#1329）
    const url = `${ORIGIN}/approvals?item=approval%3A${String(notice?.["target_id"])}&notice=${String(notice?.["notice_id"])}`;
    const push = s.sent.find((r) => r.url === phone.item.endpoint);
    expect(push?.headers.get("content-encoding")).toBe("aes128gcm");
    expect(push?.headers.get("authorization")).toContain(VAPID.publicKey);
    // 題は「承認: 依頼の題」。詳しい内容を出さない通知先にも載せる（#2288）。tag は依頼の ID（答えたフロントがこれで閉じる）
    expect(phone.open(push?.body as Buffer)).toEqual({ title: `承認: ${ISSUE_TITLE}`, body: "承認するまで、作り始めません。（#12）", url: `${url}&via=web_push`, tag: notice?.["target_id"], kind: "approval" });
    // 設定が切の Slack は、種類ごとの決まった題・止まること・課題の番号と ID だけの URL で、名前も題も持たない
    const slack = s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "";
    expect(JSON.parse(slack)).toEqual({ text: `${slackPlain("承認: この内容で作るか")}\n承認するまで、作り始めません。開くと、内容を読んで答えられます。（#12）\n${url}&via=slack` });
    for (const name of ["acme-web", "acme/Web", ISSUE_TITLE]) expect(slack).not.toContain(name);
    expect(Object.values(s.rows()[0]?.["deliveries"] as object)).toEqual([{ state: "sent", attempts: 1 }, { state: "sent", attempts: 1 }]);

    // 依頼の送り直しでも、ストリームの送り直しでも 2 度知らせない
    expect(await again()).toBe("recorded");
    await s.deliver();
    expect(s.rows()).toHaveLength(1);
    expect(s.sent).toHaveLength(2);
    // 宛先の値をログに出さない
    for (const line of s.lines) expect(line).not.toMatch(/hooks\.slack|fcm\.googleapis/);
  });

  it("詳しい内容を出す通知先にだけ、プロジェクトの名前を載せ、リポジトリの名前と資料の文は載せない", async () => {
    const s = setup();
    const phone = device();
    await s.add({ ...phone.item, show_details: true });
    await s.slack();
    await s.requestApproval();
    await s.deliver();
    const opened = phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer) as { title: string; body: string };
    expect(opened.body).toBe("acme-web: 承認するまで、作り始めません。（#12）");
    // 通知の題は「承認待ち・問い合わせ」の行の題（依頼の題）にする（#1329）
    expect(opened.title).toBe(`承認: ${ISSUE_TITLE}`);
    const slack = s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "";
    expect(slack).not.toContain("acme-web");
    for (const text of [opened.body, slack]) for (const hidden of ["acme/", ISSUE_TITLE]) expect(text).not.toContain(hidden);
    expect(opened.title).not.toContain("acme/");
  });

  it.each(["sprint_stopped", "sprint_finished", "cap_reached"] as const)("依頼でない %s の行は、まだ送っていなくても送らず、一覧では読める（#1329・#632）", async (kind) => {
    const s = setup();
    await s.add(device().item);
    await s.slack();
    await s.requestApproval();
    const [row] = s.rows();
    s.w.table.seed("notices", { ...row, kind, target_id: `spr_${uuid(0x77)}` } as never);
    await s.deliver();
    expect(s.sent).toEqual([]);
    const list = await s.w.read(human(OWNER), "notices.list", {});
    expect(list.items).toMatchObject([{ kind, target_id: `spr_${uuid(0x77)}` }]);
    expect((OPERATIONS.find((op) => op.name === "notices.list")?.result as z.ZodType).safeParse(list).error).toBeUndefined();
  });

  it("長い題でも、Web Push の暗号化した本文が 4,096 バイトを超えない", async () => {
    const s = setup();
    const phone = device();
    await s.add({ ...phone.item, show_details: true });
    await s.requestApproval();
    s.issue.title = "🚀".repeat(128);
    s.w.table.seed("projects", { ...s.w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }), name: "名".repeat(2_000) } as never);
    await s.deliver();
    const body = s.sent[0]?.body as Buffer;
    expect(body.length).toBeLessThanOrEqual(4_096);
    expect((phone.open(body) as { body: string }).body).toMatch(new RegExp(`^${"名".repeat(7)}…: 承認するまで、作り始めません。（#12 (🚀)+…$`, "u"));
  });

  it("できてから 60 分を過ぎた通知は送らない", async () => {
    const s = setup();
    await s.slack();
    await s.requestApproval();
    s.w.now.ms += 3_600_001;
    await s.deliver();
    expect(s.sent).toEqual([]);
    expect(Object.values(s.rows()[0]?.["deliveries"] as object)).toEqual([{ state: "skipped", attempts: 0 }]);
  });
});

describe("nd-factory が自分で付けた承認のチェックは、承認を出すのを止めない（#3671）", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } });
  /** 付けられたチェックを PR の状態に数える GitHub。others は、ほかのチェックの状態ごとの件数 */
  function githubWith(others: Record<string, number>) {
    let own: string | null = null;
    const fetch = async (input: Request): Promise<Response> => {
      const { pathname } = new URL(input.url);
      if (pathname.endsWith("/access_tokens")) return Response.json({ token: "example-token" }, { status: 201 });
      if (pathname.includes("/statuses/")) {
        own = ((await input.json()) as { state: string }).state.toUpperCase();
        return Response.json({}, { status: 201 });
      }
      const checkRunCountsByState = Object.entries(others).map(([state, count]) => ({ state, count }));
      const statusContextCountsByState = own === null ? [] : [{ state: own, count: 1 }];
      const all = [...checkRunCountsByState, ...statusContextCountsByState];
      const state = all.some((one) => one.state === "FAILURE") ? "FAILURE" : all.some((one) => one.state === "PENDING" || one.state === "IN_PROGRESS") ? "PENDING" : "SUCCESS";
      const totalCount = all.reduce((sum, { count }) => sum + count, 0);
      const commit = { status: own === null ? null : { context: { state: own } }, statusCheckRollup: { state, contexts: { totalCount, checkRunCountsByState, statusContextCountsByState } } };
      return Response.json({ data: { repository: { pullRequest: { headRefOid: HEAD, changedFiles: 1, additions: 1, deletions: 0, commits: { nodes: [{ commit }] } } } } });
    };
    const log = createLogger({ request_id: "-", fn: "test", endpoint: "user" }, () => {});
    const github = createGithubApp({ appId: "77", clientId: "acme-client", slug: "acme-app", clientSecretId: "secret", privateKeyId: "key" }, async () => privateKey, { clock: createClock(), log, fetch });
    return { github, own: () => own };
  }
  const requested = async (step: string, others: Record<string, number>) => {
    const { github, own } = githubWith(others);
    const s = setup(github);
    await s.slack();
    expect((await s.requestApproval(MCH, OWNER, { step })).recorded).toBe("recorded");
    expect(own()).toBe("PENDING");
    await s.deliver();
    const [row] = (await s.w.read(human(OWNER), "approvals.list", { state: "waiting" })).items;
    const count = (await s.w.read(human(OWNER), "waiting_counts.get", {})).item?.["waiting"];
    return { s, row, shown: { answerable: row?.["answerable"], count, sent: s.sent.length } };
  };

  it.each(["approve_merge", "release_pull"])("%s の承認は、ほかのチェックが済んでいれば一覧・件数・通知に出て、答えられる", async (step) => {
    const { s, row, shown } = await requested(step, { SUCCESS: 18, SKIPPED: 2 });
    expect(shown).toEqual({ answerable: true, count: 1, sent: 1 });
    expect(await s.w.call(human(OWNER), "approvals.answer", { approval_id: row?.["approval_id"], version: row?.["version"], material_digest: "a".repeat(64), answer: "approved" })).toMatchObject({ ok: true });
  });

  it.each([
    ["動いている", { SUCCESS: 18, IN_PROGRESS: 1 }],
    ["落ちている", { SUCCESS: 18, FAILURE: 1 }],
  ])("ほかのチェックが%s間は、一覧・件数・通知に出さない", async (_name, others) => {
    expect((await requested("release_pull", others)).shown).toEqual({ answerable: false, count: 0, sent: 0 });
  });
});

describe("人が今答えられる承認だけを知らせる（#1107）", () => {
  // マシンは 60 秒ごとに、同じ承認を待っていると知らせる
  const heartbeat = (s: ReturnType<typeof setup>) => s.w.waits([{ container_id: SES, repository: "acme/web", digests: ["a".repeat(64)] }]);
  const answerable = async (s: ReturnType<typeof setup>) => (await s.w.read(human(OWNER), "approvals.list", { state: "waiting" })).items.map((row) => row["answerable"]);

  it.each([
    ["CI が動いている", { ci: "pending" as const }],
    ["CI が落ちた", { ci: "failure" as const }],
    ["先頭が資料と違う", { head_sha: "f".repeat(40) }],
  ])("%sリリースの PR の承認は、作ってもハートビートが来ても定期の回が来ても届かず、答えられるようになった後に 1 回だけ届く（#2303）", async (_name, now) => {
    const s = setup();
    const ready = { ...s.pull };
    Object.assign(s.pull, now);
    await s.slack();
    expect((await s.requestApproval(MCH, OWNER, { step: "release_pull" })).recorded).toBe("recorded");
    await heartbeat(s);
    await s.deliver();
    // 行ができてから 60 分を過ぎても、待たせた通知は捨てない
    s.w.now.ms += 2 * 3_600_000;
    await heartbeat(s);
    await s.digest();
    expect(await answerable(s)).toEqual([false]);
    expect(s.sent).toEqual([]);

    Object.assign(s.pull, ready);
    expect(await answerable(s)).toEqual([true]);
    await s.digest();
    await heartbeat(s);
    await s.deliver();
    await s.digest();
    expect(s.rows()).toMatchObject([{ user_id: OWNER, kind: "approval", issue_numbers: [12] }]);
    expect(s.sent).toHaveLength(1);
  });

  it("マシンの API の部品は、PR の今の値を読まずに通知の行を作り、CI が通っていればすぐ 1 回だけ届く（#2303）", async () => {
    const s = setup();
    await s.slack();
    await s.requestApproval();
    await heartbeat(s);
    expect(s.pullReads()).toBe(0);
    expect(s.rows()).toHaveLength(1);
    await s.deliver();
    await s.digest();
    expect(s.pullReads()).toBe(1);
    expect(s.sent).toHaveLength(1);
  });
});

describe("一覧に行が出る依頼だけを送る（#2288）", () => {
  const listed = async (s: ReturnType<typeof setup>) =>
    (await s.w.read(human(OWNER), "approvals.list", { state: "waiting" })).items.filter((row) => row["answerable"] === true).map((row) => row["approval_id"]);
  // 依頼の行を書き換える
  const change = (s: ReturnType<typeof setup>, approvalId: unknown, over: object) => {
    const row = s.w.table.rows("decisions").find((r) => r["sk"] === `APPROVAL#${String(approvalId)}`);
    const { waiting_since: _waiting, ...rest } = row as Record<string, unknown>;
    s.w.table.seed("decisions", { ...((over as { state?: string }).state === undefined ? row : rest), ...over } as never);
  };
  const states = (s: ReturnType<typeof setup>) => s.rows().map((r) => Object.values(r["deliveries"] as Record<string, { state: string }>).map((d) => d.state));

  it("ハートビートの判定も一覧と同じ依頼の一覧を見て、同じ承認を後から出し直された前の依頼を知らせない", async () => {
    const s = setup();
    // 前の依頼は、作った直後の判定に失敗して印が残っている
    const spy = vi.spyOn(s.w.db, "queryIndex").mockRejectedValue(new Error("throttled"));
    await s.requestApproval();
    spy.mockRestore();
    const [first] = s.w.table.rows("decisions").filter((r) => r["notice_pending"] === true);
    expect(first).toBeDefined();
    await s.requestApproval(MCH, OWNER, { digest: "b".repeat(64) });
    // 前の依頼の取り消しがまだ済んでいない
    s.w.table.seed("decisions", first as never);
    await s.w.waits([{ container_id: SES, repository: "acme/web", digests: ["a".repeat(64), "b".repeat(64)] }]);
    const answerable = await listed(s);
    expect(answerable).toHaveLength(1);
    expect(answerable).not.toContain(first?.["approval_id"]);
    expect(s.rows().map((r) => r["target_id"])).toEqual(answerable);
  });

  it.each([
    ["答え済み", { state: "answered" }],
    ["取り下げ済み", { state: "canceled" }],
  ])("%sの依頼は、行ができていても送らず、後の回にも送らない", async (_name, over) => {
    const s = setup();
    await s.slack();
    await s.requestApproval();
    change(s, s.rows()[0]?.["target_id"], over);
    await s.deliver();
    await s.digest();
    expect(s.sent).toEqual([]);
    expect(states(s)).toEqual([["skipped"]]);
  });

  it("送る前に同じ承認を出し直されたら、一覧に出る後の依頼だけを送る", async () => {
    const s = setup();
    await s.slack();
    await s.requestApproval();
    const [first] = s.w.table.rows("decisions").filter((r) => r["state"] === "waiting");
    await s.requestApproval(MCH, OWNER, { digest: "b".repeat(64) });
    // 取り消しが済んでいなくても、出し直されたことで見分ける
    s.w.table.seed("decisions", first as never);
    await s.deliver();
    expect(s.sent).toHaveLength(1);
    const [answerable] = await listed(s);
    expect(String(s.sent[0]?.body)).toContain(String(answerable));
    expect(answerable).not.toBe(first?.["approval_id"]);
    expect(states(s).flat().sort()).toEqual(["sent", "skipped"]);
  });

  it("捌いている途中の依頼は送らず、人へ出て一覧に出たら、題と文のある 1 件の通知で 1 回だけ送る", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.requestApproval();
    change(s, s.rows()[0]?.["target_id"], { issuer: "worker", triage: "organizer", triage_until: new Date(s.w.now.ms + 20 * 60_000).toISOString() });
    // 時刻を進めても PC の接続が切れたことにならないよう、最後のハートビートを先の時刻にする
    s.w.machine(MCH, OWNER, { last_heartbeat_at: new Date(s.w.now.ms + 86_400_000).toISOString() });
    await s.deliver();
    await s.digest();
    expect(await listed(s)).toEqual([]);
    expect(s.sent).toEqual([]);
    expect(states(s)).toEqual([["pending"]]);

    s.w.now.ms += 20 * 60_000;
    expect(await listed(s)).toHaveLength(1);
    await s.digest();
    await s.digest();
    expect(s.sent).toHaveLength(1);
    expect(phone.open(s.sent[0]?.body as Buffer)).toMatchObject({ title: `承認: ${ISSUE_TITLE}`, tag: s.rows()[0]?.["target_id"] });
    expect(states(s)).toEqual([["sent"]]);
  });

  it("送る直前に CI が落ちていたら送らず、通ってから送る。待つ間に取り下げたら送らない", async () => {
    const s = setup();
    await s.slack();
    await s.requestApproval();
    s.pull.ci = "failure";
    await s.deliver();
    await s.digest();
    expect(s.sent).toEqual([]);
    s.pull.ci = "success";
    await s.digest();
    expect(s.sent).toHaveLength(1);

    const t = setup();
    await t.slack();
    await t.requestApproval();
    t.pull.ci = "failure";
    await t.deliver();
    change(t, t.rows()[0]?.["target_id"], { state: "canceled" });
    t.pull.ci = "success";
    await t.digest();
    expect(t.sent).toEqual([]);
    expect(states(t)).toEqual([["skipped"]]);
  });

  it("まとめて送る 1 通も、送る直前に一覧に出ない依頼を数えない", async () => {
    const s = setup();
    const { item } = await s.slack();
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: item["destination_id"], digest: true }, false);
    await s.requestApproval();
    await s.requestApproval(MCH, OWNER, { pr: null, digest: "b".repeat(64) });
    await s.deliver();
    expect(states(s)).toEqual([["pending"], ["pending"]]);
    s.pull.ci = "failure";
    s.w.now.ms = Date.parse("2026-12-10T09:00:00.000Z");
    expect(await listed(s)).toHaveLength(1);
    await s.digest();
    expect(s.sent.map((r) => (JSON.parse(r.body.toString()) as { text: string }).text)).toEqual([`まとめて答えればよいものが 1 件あります\n${ORIGIN}/approvals`]);
    expect(states(s).flat().sort()).toEqual(["pending", "sent"]);
  });

  it("作った直後の判定に失敗しても依頼は作れ、次のハートビートが 1 回だけ知らせる", async () => {
    const s = setup();
    // 知らせる判定だけを失敗させる: 作った後の、待っている依頼の索引の読み
    const spy = vi.spyOn(s.w.db, "queryIndex").mockRejectedValue(new Error("throttled"));
    expect((await s.requestApproval()).recorded).toBe("recorded");
    spy.mockRestore();
    expect(s.rows()).toEqual([]);
    const beat = () => s.w.waits([{ container_id: SES, repository: "acme/web", digests: ["a".repeat(64)] }]);
    await beat();
    await beat();
    expect(s.rows()).toHaveLength(1);
  });

  it.each([
    ["ask", "質問"],
    ["ask_verification", "検証依頼"],
  ])("詳しい内容を出さない通知先でも、%s の通知の題に依頼の題を載せる", async (step, head) => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.requestApproval(MCH, OWNER, { step, pr: null });
    await s.deliver();
    expect(phone.open(s.sent[0]?.body as Buffer)).toMatchObject({ title: `${head}: ${ISSUE_TITLE}` });
  });
});

describe("承認の通知に載せるもの（#3980）", () => {
  const openedBy = (s: ReturnType<typeof setup>, phone: ReturnType<typeof device>) => phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer) as { title: string; body: string };
  const slackText = (s: ReturnType<typeof setup>) => (JSON.parse(s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "{}") as { text: string }).text;
  const behavior_change = { state: "known", before: "1 件ずつ保存する", after: "請求書を 1 回で保存できます" };

  it("詳しい内容を出す通知先に、変わる動作と、GitHub から読んだ Issue の今の題を載せ、出さない Slack には載せない", async () => {
    const s = setup();
    const phone = device();
    s.issue.title = "請求書の一括ダウンロード";
    await s.add({ ...phone.item, show_details: true });
    await s.slack();
    await s.requestApproval(MCH, OWNER, { step: "release", material: { version: "v0.0.11", behavior_change } });
    await s.deliver();
    expect(openedBy(s, phone).body).toBe("acme-web: 承認するまで、公開されません。請求書を 1 回で保存できます。（#12 請求書の一括ダウンロード）");
    // 版は NDF の文なので、Slack ではリンクとして読まれないよう点を見えない字で切る
    expect(slackText(s).split("\n").slice(0, 2)).toEqual([slackPlain("承認: v0.0.11 を公開するか"), "承認するまで、公開されません。開くと、内容を読んで答えられます。（#12）"]);
  });

  it("依頼に付いた 1 文の要約を、端末の題には設定が切でも、Slack の題には入のときだけ出す。Issue の題を読めなくても届く", async () => {
    for (const show_details of [true, false]) {
      const s = setup();
      const phone = device();
      await s.add({ ...phone.item, show_details });
      await s.add({ kind: "slack", webhook_url: SLACK_URL, show_details });
      await s.requestApproval(MCH, OWNER, { material: { brief: { headline: "請求書の一括保存を作るか" } } });
      await s.deliver();
      expect(openedBy(s, phone).title).toBe("承認: 請求書の一括保存を作るか");
      expect(slackText(s).split("\n")[0]).toBe(slackPlain(show_details ? "承認: 請求書の一括保存を作るか" : "承認: この内容で作るか"));
    }
  });

  it.each([
    ["長い要約", "長".repeat(2_000), /^承認: 長+…$/],
    ["シークレットの形を含む要約", `鍵 ghp_${"A1b2".repeat(9)} を使うか`, /^承認: \[redacted\]$/],
  ])("%s でも依頼を断らず、伏せて保存し、題は送る上限で切って届く", async (_name, headline, expected) => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    const { recorded } = await s.requestApproval(MCH, OWNER, { material: { brief: { headline } } });
    expect(recorded).toBe("recorded");
    expect(JSON.stringify(s.w.table.rows("decisions"))).not.toContain("ghp_");
    await s.deliver();
    const { title } = openedBy(s, phone);
    expect(title).toMatch(expected);
    expect(noticeWidth(title)).toBeLessThanOrEqual(80);
  });

  it.each([["main と衝突した", true], [null, false]] as const)("もう一度承認を求めた理由が %s のとき、Web Push と Slack の頭の印の有無は %s", async (reask, marked) => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.slack();
    await s.requestApproval(MCH, OWNER, { reask });
    await s.deliver();
    expect([openedBy(s, phone).title, slackText(s)].map((said) => said.startsWith("【再承認依頼】"))).toEqual([marked, marked]);
  });
});

describe("プロジェクトを見られない人へ知らせない（I2 の通知の出口）", () => {
  it("始めた人が席を失っていたら、その人の行を作らず、今のチームの持ち主へ知らせる", async () => {
    const s = setup();
    await s.slack(MEMBER);
    await s.leave(MEMBER);
    expect((await s.requestApproval(MEMBER_MCH, MEMBER)).recorded).toBe("recorded");
    expect(s.rows().map((r) => r["user_id"])).toEqual([OWNER]);
    await s.deliver();
    expect(s.sent).toEqual([]);
  });

  it("行ができてから送るまでに席を失った人には送らず、一覧にも出さない", async () => {
    const s = setup();
    await s.slack();
    await s.requestApproval();
    await s.leave(OWNER);
    await s.deliver();
    expect(s.sent).toEqual([]);
    expect((await s.w.read(human(OWNER), "notices.list", {})).items).toEqual([]);
    expect(await s.w.call(human(OWNER), "notices.mark_read", { notice_id: s.rows()[0]?.["notice_id"] }, false)).toEqual(refusal(404, "not_found"));
  });
});

describe("通知の一覧と既読（F14）", () => {
  it("自分の通知を新しい順に分けて読み、開いたものを既読にする", async () => {
    const s = setupLater();
    await s.requestApproval();
    s.w.now.ms += 60_000;
    const [first] = s.rows();
    const copy = (n: number, over: object) => s.w.table.seed("notices", { ...first, notice_id: `ntc_${uuid(n)}`, occurred_at: new Date(s.w.now.ms + n).toISOString(), sk: `NOTICE#${new Date(s.w.now.ms + n).toISOString()}#ntc_${uuid(n)}`, ...over } as never);
    copy(1, {});
    copy(2, { project_id: OTHER_PRJ });
    const list = (item: object, who = OWNER) => s.w.read(human(who), "notices.list", item);
    const page = await list({ limit: 1 });
    expect(page.items.map((n) => n["notice_id"])).toEqual([`ntc_${uuid(1)}`]);
    const next = await list({ limit: 1, cursor: page.next_cursor });
    expect(next).toMatchObject({ items: [{ notice_id: first?.["notice_id"], read_at: null }], next_cursor: null });
    expect((await list({}, OUTSIDER)).items).toEqual([]);

    const read = () => s.w.call(human(OWNER), "notices.mark_read", { notice_id: first?.["notice_id"] }, false);
    const read_at = new Date(s.w.now.ms).toISOString();
    expect(await read()).toEqual({ ok: true, item: { notice_id: first?.["notice_id"], read_at } });
    s.w.now.ms += 1000;
    expect((await read()).item).toMatchObject({ read_at });
    expect(await s.w.call(human(MEMBER), "notices.mark_read", { notice_id: first?.["notice_id"] }, false)).toEqual(refusal(404, "not_found"));
    const shape = OPERATIONS.find((op) => op.name === "notices.list")?.result as z.ZodType;
    expect(shape.safeParse(await list({})).error).toBeUndefined();
  });
});

describe("通知の既読で読む行（#3647）", () => {
  const HOUR_MS = 3_600_000;
  // 時刻 ms と番号 n から決まる通知の ID
  const noticeId = (ms: number, n: number) => {
    const at = ms.toString(16).padStart(12, "0");
    return `ntc_${at.slice(0, 8)}-${at.slice(8)}-7000-8000-${n.toString(16).padStart(12, "0")}`;
  };
  // ageMs 前に起きた通知の行を入れ、ID を返す。aheadMs は、ID の時刻が発生の時刻より進んでいる長さ
  const seedNotice = (s: ReturnType<typeof setup>, n: number, ageMs: number, { aheadMs = 0, ...over }: Partial<NoticeRow> & { aheadMs?: number } = {}) => {
    const occurredMs = s.w.now.ms - ageMs;
    const notice_id = noticeId(occurredMs + aheadMs, n);
    s.w.table.seed("notices", writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id, user_id: OWNER, kind: "approval", project_id: PRJ, target_id: `apr_${uuid(n)}`, occurred_at: new Date(occurredMs).toISOString(), deliveries: {}, ...over } as NoticeRow));
    return notice_id;
  };
  const markRead = async (s: ReturnType<typeof setup>, ids: readonly string[], principal: Principal = human(OWNER)) => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation: "notices.mark_read", token: null, principal, items: ids.map((notice_id) => ({ notice_id })), requestId: "req-1", remainingMs: () => 10_000 }, s.w.deps);
    if (result.kind !== "items") throw new Error(`要素ごとの結果が返らない: ${JSON.stringify(result)}`);
    return result.items;
  };
  const marked = (notice_id: string, s: ReturnType<typeof setup>) => ({ ok: true, item: { notice_id, read_at: new Date(s.w.now.ms).toISOString() } });

  // 1 時間ずつ違う通知を count 件入れ、1 件の既読ごとに、notices の表の問い合わせが返した行の数を数える
  const rowsReadWith = async (count: number) => {
    const s = setup();
    const ids = Array.from({ length: count }, (_, n) => seedNotice(s, n, n * HOUR_MS));
    const query = s.w.db.query;
    let rowsRead = 0;
    s.w.db.query = async (table, ...rest) => {
      const page = await query(table, ...rest);
      if (table === "notices") rowsRead += page.items.length;
      return page;
    };
    const measure = async (id: string, expected: object) => {
      rowsRead = 0;
      expect(await markRead(s, [id])).toEqual([expected]);
      return rowsRead;
    };
    const [newest = "", oldest = ""] = [ids[0], ids.at(-1)];
    return { newest: await measure(newest, marked(newest, s)), oldest: await measure(oldest, marked(oldest, s)), missing: await measure(noticeId(s.w.now.ms - 5 * HOUR_MS, 0xffff), refusal(404, "not_found")) };
  };

  it("返る行の数は、通知が 10 件でも 1,000 件でも同じで、通知の総数で増えない", async () => {
    const few = await rowsReadWith(10);
    expect(await rowsReadWith(1_000)).toEqual(few);
    expect(few).toEqual({ newest: 1, oldest: 1, missing: 1 });
  });

  it.each([1, 5 * 60_000, 30 * 60_000])("ID の時刻が発生の時刻より %d ミリ秒進んだ通知も既読にする", async (aheadMs) => {
    const s = setup();
    const id = seedNotice(s, 1, HOUR_MS, { aheadMs });
    expect(await markRead(s, [id])).toEqual([marked(id, s)]);
    expect(s.rows()[0]).toMatchObject({ notice_id: id, read_at: new Date(s.w.now.ms).toISOString() });
  });

  it("1 回の要求に既読を並べると、見えるプロジェクトを 1 回だけ読み、1 つずつ送ったときと同じ結果を返す", async () => {
    const seeded = () => {
      const s = setup();
      const ids = [seedNotice(s, 1, 0), seedNotice(s, 2, HOUR_MS, { project_id: OTHER_PRJ }), seedNotice(s, 3, 2 * HOUR_MS), noticeId(s.w.now.ms, 0xffff)];
      return { s, ids, reads: vi.spyOn(s.w.db, "queryIndex") };
    };
    const together = seeded();
    const result = await markRead(together.s, together.ids);
    const visibleReads = together.reads.mock.calls.filter(([, index]) => index === "team-projects");
    expect(visibleReads).toHaveLength(1);

    const apart = seeded();
    const one: unknown[] = [];
    for (const id of apart.ids) one.push(...(await markRead(apart.s, [id])));
    expect(result).toEqual(one);
    expect(one).toEqual([marked(apart.ids[0] ?? "", apart.s), refusal(404, "not_found"), marked(apart.ids[2] ?? "", apart.s), refusal(404, "not_found")]);
  });

  it.each<[string, Partial<NoticeRow>, Principal]>([
    ["ほかの人の通知", { user_id: MEMBER }, human(OWNER)],
    ["今は見えないプロジェクトの通知", { project_id: OTHER_PRJ }, human(OWNER)],
    ["プロジェクトを持たないストレージの通知", { kind: "storage", project_id: undefined, target_id: MCH, storage: { notice: "stop", machine_name: "acme-pc", free_bytes: null, forecast_seconds: null, top: [] } }, human(OWNER)],
    ["委任が指した持ち主だけの通知", { owner_only: true }, delegation(OWNER)],
  ])("%s は 404 not_found にし、既読にしない", async (_, over, principal) => {
    const s = setup();
    const id = seedNotice(s, 1, 0, over);
    expect(await markRead(s, [id], principal)).toEqual([refusal(404, "not_found")]);
    expect(s.rows()[0]?.["read_at"]).toBeUndefined();
  });

  it("持ち主だけの通知は本人のログインなら、ふつうの通知は委任でも既読にする", async () => {
    const s = setup();
    const [own, shared] = [seedNotice(s, 1, 0, { owner_only: true }), seedNotice(s, 2, 0)];
    expect(await markRead(s, [own])).toEqual([marked(own, s)]);
    expect(await markRead(s, [shared], delegation(OWNER))).toEqual([marked(shared, s)]);
  });
});

describe("通知から開いた記録（#2580）", () => {
  const features = (s: ReturnType<typeof setup>) => s.w.table.rows("audit").flatMap((row) => (row["feature"] === undefined ? [] : [row["feature"]]));

  it.each([["web_push", "notice.web_push"], ["slack", "notice.slack"]])("%s の通知から開いて初めて読むと、操作の記録に %s を 1 回だけ残す", async (via, feature) => {
    const s = setupLater();
    await s.requestApproval();
    const read = () => s.w.call(human(OWNER), "notices.mark_read", { notice_id: s.rows()[0]?.["notice_id"], via }, false);
    expect(await read()).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ ok: true });
    expect(features(s)).toEqual([feature]);
  });

  it("フロントの一覧から開いて読んだときは残さない", async () => {
    const s = setupLater();
    await s.requestApproval();
    await s.w.call(human(OWNER), "notices.mark_read", { notice_id: s.rows()[0]?.["notice_id"] }, false);
    expect(features(s)).toEqual([]);
  });
});

describe("通知先（F15）", () => {
  it("値を秘密の器だけに置き、同じ宛先は 1 つにし、外すと値も消す", async () => {
    const s = setup();
    const { item } = await s.slack();
    expect(item).toMatchObject({ kind: "slack", last4: "acme", state: "active" });
    expect([...s.secrets.values()]).toEqual([JSON.stringify({ webhook_url: SLACK_URL })]);
    expect(JSON.stringify([item, s.w.table.rows("notices"), s.w.table.rows("audit")])).not.toContain("hooks.slack.com");
    expect((await s.slack()).item).toEqual(item);
    expect(item["show_details"]).toBe(false);
    const list = async (who = OWNER) => (await s.w.read(human(who), "notification_targets.list", {})).items;
    expect(await list()).toEqual([item]);
    // ほかの利用者からは見えず、外せない
    expect(await list(MEMBER)).toEqual([]);
    const remove = (who: typeof OWNER) => s.w.call(human(who), "notification_targets.delete", { destination_id: item["destination_id"] }, false);
    expect(await remove(MEMBER)).toEqual(refusal(404, "not_found"));
    expect(await remove(OWNER)).toMatchObject({ ok: true });
    expect(s.secrets.size).toBe(0);
    expect(await list()).toEqual([]);
  });

  it("設定を持たない前からの通知先は切の扱いになり、本人だけが後から変えられ、値の器には設定を入れない", async () => {
    const s = setup();
    const { item } = await s.slack();
    const { show_details: _, ...old } = s.rows("DEST#")[0] as Record<string, unknown>;
    s.w.table.seed("notices", old as never);
    const list = async () => (await s.w.read(human(OWNER), "notification_targets.list", {})).items;
    expect(await list()).toEqual([{ ...item, show_details: false }]);
    await s.requestApproval();
    await s.deliver();
    expect(String(s.sent[0]?.body)).not.toContain("acme-web");

    const change = (show_details: boolean, who = OWNER) => s.w.call(human(who), "notification_targets.update", { destination_id: item["destination_id"], show_details }, false);
    expect(await change(true, MEMBER)).toEqual(refusal(404, "not_found"));
    expect(await change(true)).toEqual({ ok: true, item: { ...item, show_details: true } });
    expect(await list()).toEqual([{ ...item, show_details: true }]);
    // 足し直しで選び直したら、後の方に従う。選ばなければ変えない
    expect((await s.slack()).item).toMatchObject({ show_details: true });
    expect((await s.add({ kind: "slack", webhook_url: SLACK_URL, show_details: false })).item).toMatchObject({ show_details: false });
    expect(s.rows("DEST#")).toHaveLength(1);
    expect([...s.secrets.values()]).toEqual([JSON.stringify({ webhook_url: SLACK_URL })]);
  });

  it("端末の種類を、足すときに書き、種類の無い前からの通知先には後から書き足せる。値の器には入れない（#3514）", async () => {
    const s = setup();
    const own = device().item;
    const { item } = await s.add(own);
    expect(item["device"]).toBeNull();
    const change = (who = OWNER) => s.w.call(human(who), "notification_targets.update", { destination_id: item["destination_id"], device: "tablet" }, false);
    expect(await change(MEMBER)).toEqual(refusal(404, "not_found"));
    expect(await change()).toEqual({ ok: true, item: { ...item, device: "tablet" } });
    // 足し直したら、後から渡した種類に従う。渡さなければ変えない
    expect((await s.add(own)).item).toMatchObject({ device: "tablet" });
    expect((await s.add({ ...own, device: "phone" })).item).toMatchObject({ device: "phone" });
    expect((await s.w.read(human(OWNER), "notification_targets.list", {})).items).toEqual([{ ...item, device: "phone" }]);
    const added = await s.add({ ...own, endpoint: `${own.endpoint}-2`, device: "pc" });
    expect(added.item).toMatchObject({ device: "pc" });
    expect([...s.secrets.values()].some((value) => value.includes("device\":"))).toBe(false);
  });

  it("自動の名前のもとになる環境を、足すときに書き、環境の無い前からの通知先には後から書き足せる。付けた名前は変わらず、値の器にも入れない（#4301）", async () => {
    const s = setup();
    const own = device().item;
    const environment = { os: "windows", browser: "Chrome", app: true };
    const { item } = await s.add(own);
    expect(item).toMatchObject({ environment: null, name: null });
    const change = (values: object) => s.w.call(human(OWNER), "notification_targets.update", { destination_id: item["destination_id"], ...values }, false);
    await change({ name: "居間の PC" });
    expect(await change({ environment })).toEqual({ ok: true, item: { ...item, environment, name: "居間の PC" } });
    // 足し直しても、付けた名前は残る
    expect((await s.add({ ...own, environment: { ...environment, app: false } })).item).toMatchObject({ environment: { ...environment, app: false }, name: "居間の PC" });
    expect((await s.add({ ...own, endpoint: `${own.endpoint}-2`, environment })).item).toMatchObject({ environment, name: null });
    expect([...s.secrets.values()].some((value) => value.includes("environment"))).toBe(false);
  });

  it("名前を変えると読み直しても残り、null で消え、ほかの設定は変えない。長すぎる名前・空白だけの名前・ほかの人の通知先は断る（#4301）", async () => {
    const s = setup();
    const { item } = await s.slack();
    const rename = (name: string | null, who = OWNER) => s.w.call(human(who), "notification_targets.update", { destination_id: item["destination_id"], name }, false);
    const list = async () => (await s.w.read(human(OWNER), "notification_targets.list", {})).items;
    const longest = "あ".repeat(64);
    expect(await rename(` ${longest} `)).toEqual({ ok: true, item: { ...item, name: longest } });
    expect(await rename("盗み見", MEMBER)).toEqual(refusal(404, "not_found"));
    for (const name of ["あ".repeat(65), "  "]) expect(await rename(name)).toMatchObject({ ok: false, status: 400 });
    expect(await list()).toEqual([{ ...item, name: longest }]);
    expect(await rename(null)).toEqual({ ok: true, item });
    expect(await list()).toEqual([item]);
    expect(s.rows("DEST#")[0]).not.toHaveProperty("name");
  });

  it.each(["https://example.com/push/1", "http://fcm.googleapis.com/fcm/send/1", "https://push.apple.com.example.com/1"])("ブラウザーの提供元でない受け口 %s は受けない", async (endpoint) => {
    const s = setup();
    expect(await s.add({ ...device().item, endpoint })).toMatchObject({ ok: false, status: 400 });
    expect(s.secrets.size).toBe(0);
  });

  it("購読が切れた Web Push は invalid、宛先の誤った Slack は failed にして次から送らず、1 つの失敗でほかを止めない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.slack();
    s.status.push = 410;
    await s.requestApproval();
    await s.deliver();
    const states = () => Object.fromEntries(s.rows("DEST#").map((r) => [r["kind"], r["state"]]));
    expect(states()).toEqual({ web_push: "invalid", slack: "active" });
    expect(s.sent).toHaveLength(2);

    const slackId = s.rows("DEST#").find((r) => r["kind"] === "slack")?.["destination_id"];
    const test = () => s.w.call(human(OWNER), "notification_targets.test", { destination_id: slackId });
    s.status.slack = 404;
    expect((await test()).item).toEqual({ destination_id: slackId, sent: false, state: "failed" });
    expect(states()).toMatchObject({ slack: "failed" });
    // 直した後に試して届けば、また送る
    s.status.slack = 200;
    expect((await test()).item).toEqual({ destination_id: slackId, sent: true, state: "active" });
    expect(JSON.parse(String(s.sent.at(-1)?.body))).toEqual({ text: `テスト通知です\n${ORIGIN}/me` });
  });

  it.each([
    ["応答なし", { down: true }, null],
    ["504", { push: 504, slack: 504 }, null],
    ["408", { push: 408, slack: 408 }, null],
    ["相手が断った 3xx", { push: 302, slack: 302 }, false],
  ])("試しが%sなら、通知先の状態を変えず、sent は届いたか分からない null か、断られた false を返す", async (_, over, expected) => {
    const s = setup();
    await s.add(device().item);
    await s.slack();
    Object.assign(s.status, over);
    for (const { destination_id } of s.rows("DEST#")) {
      expect((await s.w.call(human(OWNER), "notification_targets.test", { destination_id })).item).toEqual({ destination_id, sent: expected, state: "active" });
    }
    expect(s.rows("DEST#").map((r) => r["state"])).toEqual(["active", "active"]);
  });

  it("試しの間に冪等キーの借りを別の要求に取り直されたら、送らずに 409 in_progress を返す", async () => {
    const s = setup();
    const { item } = await s.slack();
    // 認証の後、送る直前の照らしの前に、別の要求が借りを取り直す
    const get = s.w.db.get.bind(s.w.db);
    vi.spyOn(s.w.db, "get").mockImplementation(async (table, key, consistent) => {
      const lease = s.w.table.rows("idempotency").find((r) => r["state"] === "leased");
      if (lease !== undefined) s.w.table.seed("idempotency", { ...lease, version: Number(lease["version"]) + 1, owner_request_id: "req-2" } as never);
      return get(table, key, consistent);
    });
    expect(await s.w.call(human(OWNER), "notification_targets.test", { destination_id: item["destination_id"] })).toEqual(refusal(409, "in_progress"));
    expect(s.sent).toEqual([]);
  });
});

describe("まとめて受け取る通知先（#814）", () => {
  // 依頼を出したセッションのキュー。issues は Issue の番号と `ndf supervisor --status` の語
  const queue = (s: ReturnType<typeof setup>, issues: readonly (readonly [number, string])[]) =>
    s.w.table.seed(
      "local",
      writeRow(sessionQueueCodec, {
        schema_version: 1,
        version: 1,
        incarnation: INC,
        machine_id: MCH,
        session_id: SES,
        queue: {
          status_version: "1",
          state: "running",
          concurrency: 2,
          running: 1,
          items: issues.map(([n, result]) => ({ kind: "issue", repo: "web", name: `#${n}`, result, reason: null, title: null, position: null, waits: null, github: "acme/web" })),
          runs: [],
        },
        received_at: new Date(s.w.now.ms).toISOString(),
        expire_at: Math.floor(s.w.now.ms / 1000) + 86_400,
      }),
    );
  // 同じセッションから、Issue 13 の承認の依頼をもう 1 つ出す
  const secondApproval = (s: ReturnType<typeof setup>) =>
    s.w.requestApproval({
      container_id: SES,
      repository: "acme/web",
      issue: 13,
      pr: null,
      step: "approve_requirement",
      what: ISSUE_TITLE,
      digest: "b".repeat(64),
      material: { summary: ISSUE_TITLE, design_review: { skipped: null, rounds: 1, findings: [] }, diff: "", merge: { pulls: [], head: HEAD.slice(0, 8), into: null, deploys_checked: [], risks: [], reask: null }, unknown_fields: [], truncated: [] },
    });
  // Slack をまとめて受け取る通知先にし、端末の通知はすぐ送るまま
  const batched = async (s: ReturnType<typeof setup>, hours?: number[]) => {
    const phone = device();
    await s.add(phone.item);
    const slack = (await s.slack()) as unknown as { item: { destination_id: string } };
    expect(await s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack.item.destination_id, digest: true, ...(hours === undefined ? {} : { digest_hours: hours }) }, false)).toMatchObject({ ok: true, item: { digest: true } });
    return phone;
  };
  const slackTexts = (s: ReturnType<typeof setup>) => s.sent.filter((r) => r.url === SLACK_URL).map((r) => (JSON.parse(r.body.toString()) as { text: string }).text);
  const at = (s: ReturnType<typeof setup>, iso: string) => (s.w.now.ms = Date.parse(iso));

  it("急ぎでない通知は、まとめて受け取る通知先へは決めた時刻に件数つきの 1 通で届き、すぐ送る通知先へはすぐ届く。0 件なら送らない", async () => {
    const s = setup();
    const phone = await batched(s);
    // ほかに進められる Issue（14 が実行中）があるので急がない
    queue(s, [[12, "asking"], [13, "asking"], [14, "running"]]);
    await s.requestApproval();
    await secondApproval(s);
    await s.deliver();
    expect(s.sent.filter((r) => r.url === phone.item.endpoint)).toHaveLength(2);
    expect(slackTexts(s)).toEqual([]);
    expect(s.rows().map((r) => r["digest_pending"])).toEqual(["DIGEST", "DIGEST"]);

    // 9 時（利用者の時刻帯。設定の無い人は UTC）の前は送らない
    await s.digest();
    expect(slackTexts(s)).toEqual([]);
    at(s, "2026-12-10T09:00:00.000Z");
    await s.digest();
    expect(slackTexts(s)).toEqual([`まとめて答えればよいものが 2 件あります\n${ORIGIN}/approvals`]);
    expect(s.rows().map((r) => r["digest_pending"])).toEqual([undefined, undefined]);
    // 送った通知は次の時刻に数えない。待つものが 0 件なら送らない
    at(s, "2026-12-10T13:00:00.000Z");
    await s.digest();
    expect(slackTexts(s)).toHaveLength(1);
  });

  it("時刻を待つ間に答えた依頼は数えず、残りが 0 件なら送らない", async () => {
    const s = setup();
    await batched(s);
    queue(s, [[12, "asking"], [14, "running"]]);
    await s.requestApproval();
    await s.deliver();
    // 依頼を出したセッションが待つのをやめた（答えた・取り消した）
    await s.w.waits([{ container_id: SES, repository: "acme/web", digests: [] }]);
    at(s, "2026-12-10T09:00:00.000Z");
    await s.digest();
    expect(slackTexts(s)).toEqual([]);
    expect(s.rows()[0]?.["digest_pending"]).toBeUndefined();
  });

  it("送る時刻は通知先ごとに変えられ、利用者の時刻帯で数える", async () => {
    const s = setup();
    await batched(s, [8, 18]);
    s.w.table.seed("users", writeRow(userCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, login_count: 1, display_name: "acme-dev", time_zone: "Asia/Tokyo", created_at: "2026-12-01T00:00:00.000Z" }));
    queue(s, [[12, "asking"], [14, "queued"]]);
    await s.requestApproval();
    await s.deliver();
    // 2026-12-10T09:00Z は東京の 18 時
    at(s, "2026-12-10T08:59:00.000Z");
    await s.digest();
    expect(slackTexts(s)).toEqual([]);
    at(s, "2026-12-10T09:00:00.000Z");
    await s.digest();
    expect(slackTexts(s)).toEqual([`まとめて答えればよいものが 1 件あります\n${ORIGIN}/approvals`]);
  });

  it("急ぎ（ほかに進められる Issue が無い）は、まとめて受け取る通知先へもすぐ届く", async () => {
    const s = setup();
    await batched(s);
    queue(s, [[12, "asking"], [15, "blocked"]]);
    await s.requestApproval();
    await s.deliver();
    expect(slackTexts(s)).toEqual([`${TEXT_OFF}\n${ORIGIN}/approvals?item=approval%3A${String(s.rows()[0]?.["target_id"])}&notice=${String(s.rows()[0]?.["notice_id"])}&via=slack`]);
    expect(s.rows()[0]?.["digest_pending"]).toBeUndefined();
  });

  it("待つ間に急ぎへ変わった通知は、時刻を待たずに、変わった後の回で 1 件の通知として届く", async () => {
    const s = setup();
    await batched(s);
    queue(s, [[12, "asking"], [14, "running"]]);
    await s.requestApproval();
    await s.deliver();
    expect(slackTexts(s)).toEqual([]);
    // 14 が終わり、キューにほかに進められる Issue が無くなった
    s.w.now.ms += 5 * 60_000;
    queue(s, [[12, "asking"], [14, "done"]]);
    await s.digest();
    expect(slackTexts(s)).toHaveLength(1);
    expect(slackTexts(s)[0]).toContain(TEXT_OFF);
    expect(s.rows()[0]?.["digest_pending"]).toBeUndefined();
    // 決めた時刻には、もう数えない
    at(s, "2026-12-10T09:00:00.000Z");
    await s.digest();
    expect(slackTexts(s)).toHaveLength(1);
  });

  it("設定していない通知先は、急ぎでなくてもすぐ届き、定期の関数は何も送らない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.slack();
    queue(s, [[12, "asking"], [14, "running"]]);
    await s.requestApproval();
    await s.deliver();
    expect(s.sent).toHaveLength(2);
    expect(s.rows()[0]?.["digest_pending"]).toBeUndefined();
    expect(Object.values(s.rows()[0]?.["deliveries"] as object)).toEqual([{ state: "sent", attempts: 1 }, { state: "sent", attempts: 1 }]);
    expect((await s.w.read(human(OWNER), "notification_targets.list", {})) as { items: unknown[] }).toMatchObject({ items: [{ digest: false, digest_hours: [9, 13, 17] }, { digest: false, digest_hours: [9, 13, 17] }] });
    at(s, "2026-12-10T09:00:00.000Z");
    await s.digest();
    expect(s.sent).toHaveLength(2);
  });

  it("まとめて受け取るのをやめると、待たせた通知は次の回に 1 件ずつ送る", async () => {
    const s = setup();
    await batched(s);
    queue(s, [[12, "asking"], [14, "running"]]);
    await s.requestApproval();
    await s.deliver();
    const [slack] = ((await s.w.read(human(OWNER), "notification_targets.list", {})) as unknown as { items: { destination_id: string; kind: string }[] }).items.filter((t) => t.kind === "slack");
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack?.destination_id, digest: false }, false);
    await s.digest();
    expect(slackTexts(s)).toEqual([expect.stringContaining(TEXT_OFF)]);
    expect(s.rows()[0]?.["digest_pending"]).toBeUndefined();
  });

  it("送る時刻は 0〜23 時を 1 つ以上受け、早い順にそろえて重なりを除く", async () => {
    const s = setup();
    const slack = (await s.slack()) as unknown as { item: { destination_id: string } };
    const update = (digest_hours: number[]) => s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack.item.destination_id, digest: true, digest_hours }, false);
    for (const digest_hours of [[24], [-1], []]) expect(await update(digest_hours)).toMatchObject({ ok: false, status: 400 });
    expect(await update([17, 9, 9])).toMatchObject({ ok: true, item: { digest: true, digest_hours: [9, 17] } });
  });
});

describe("まとめて送る時刻を過ぎたか（#814）", () => {
  const ms = (iso: string) => Date.parse(iso);
  it.each([
    ["2026-12-10T03:00:00.000Z", "2026-12-10T08:59:59.000Z", "UTC", false],
    ["2026-12-10T03:00:00.000Z", "2026-12-10T09:00:00.000Z", "UTC", true],
    // 待ち始めがちょうどその時刻なら、次の時刻まで待つ
    ["2026-12-10T09:00:00.000Z", "2026-12-10T12:59:00.000Z", "UTC", false],
    // 東京の 9 時は UTC の 0 時。インドの 13 時は UTC の 7 時 30 分
    ["2026-12-09T20:00:00.000Z", "2026-12-10T00:00:00.000Z", "Asia/Tokyo", true],
    ["2026-12-10T05:00:00.000Z", "2026-12-10T07:30:00.000Z", "Asia/Kolkata", true],
    ["2026-12-10T05:00:00.000Z", "2026-12-10T07:29:00.000Z", "Asia/Kolkata", false],
    // 知らない時刻帯は UTC で数える
    ["2026-12-10T03:00:00.000Z", "2026-12-10T09:00:00.000Z", "Acme/Nowhere", true],
  ] as const)("%s から %s（%s）は %s", (since, now, zone, due) => {
    expect(digestDue(ms(since), ms(now), [9, 13, 17], zone)).toBe(due);
  });
});

describe("通知のトグル（#1753）", () => {
  type World = ReturnType<typeof setup>;
  const AT = "2026-12-01T00:00:00.000Z";
  const flag = (s: World, user_id: string, name: string, on: boolean) => s.w.table.seed("saas", writeRow(userFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name, user_id, on, updated_at: AT }));
  const states = (s: World) => s.rows().map((r) => Object.values(r["deliveries"] as Record<string, { state: string }>).map((d) => d.state));
  const afterCache = (s: World) => (s.w.now.ms += FLAG_CACHE_MS);

  it("Off の種類だけ送らずに disabled にし、通知は一覧に残り、On に戻しても送り直さない", async () => {
    const s = setup();
    flag(s, OWNER, "notice.web_push", false);
    const phone = device();
    await s.add(phone.item);
    await s.slack();
    await s.requestApproval();
    await s.deliver();
    expect(s.sent.map((r) => r.url)).toEqual([SLACK_URL]);
    const byKind = Object.fromEntries(s.rows("DEST#").map((d) => [d["kind"], (s.rows()[0]?.["deliveries"] as Record<string, unknown>)[String(d["destination_id"])]]));
    expect(byKind).toEqual({ web_push: { state: "disabled", attempts: 0 }, slack: { state: "sent", attempts: 1 } });
    // 通知先は止まった扱いにしない
    expect(s.rows("DEST#").map((d) => d["state"])).toEqual(["active", "active"]);
    expect((await s.w.read(human(OWNER), "notices.list", {})).items).toMatchObject([{ kind: "approval", read_at: null }]);
    expect((await s.w.read(human(OWNER), "approvals.list", { state: "waiting" })).items).toHaveLength(1);

    flag(s, OWNER, "notice.web_push", true);
    afterCache(s);
    await s.deliver();
    expect(s.sent).toHaveLength(1);
  });

  it("まとめて受け取る通知先でも、Off なら待たせずに disabled にし、待つ間に Off になった分も送らない", async () => {
    const s = setup();
    flag(s, OWNER, "notice.slack", false);
    const slack = await s.slack();
    await s.w.call(human(OWNER), "notification_targets.update", { destination_id: slack.item["destination_id"], digest: true }, false);
    await s.requestApproval();
    const [notice] = s.rows();
    await s.deliver();
    expect(states(s)).toEqual([["disabled"]]);
    expect(s.rows()[0]?.["digest_pending"]).toBeUndefined();

    s.w.table.seed("notices", { ...notice, deliveries: { [String(slack.item["destination_id"])]: { state: "pending", attempts: 0 } }, digest_pending: "DIGEST" } as never);
    s.w.now.ms += 60 * 60_000 * 24;
    await s.digest();
    expect(states(s)).toEqual([["disabled"]]);
    expect(s.sent).toEqual([]);
  });

  it("Off の人の試しは、送らずに 404 feature_disabled で断る", async () => {
    const s = setup();
    flag(s, OWNER, "notice.slack", false);
    const { item } = await s.slack();
    expect(await s.w.call(human(OWNER), "notification_targets.test", { destination_id: item["destination_id"] })).toEqual(refusal(404, "feature_disabled"));
    expect(s.sent).toEqual([]);
  });

  it("誰も値を決めていなければ届き、全体で Off にした種類は届かない", async () => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.slack();
    s.w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "notice.slack", on: false, updated_at: AT }));
    await s.requestApproval();
    await s.deliver();
    expect(s.sent.map((r) => r.url)).toEqual([phone.item.endpoint]);
  });
});
