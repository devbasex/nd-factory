import { createDecipheriv, createECDH, generateKeyPairSync, hkdfSync, randomBytes } from "node:crypto";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { sessionQueueCodec } from "@nd-factory/contracts/rows/local";
import { noticeCodec, noticeKind, type NoticeRow, type StorageNoticeFacts } from "@nd-factory/contracts/rows/notices";
import { storageNoticeText } from "@nd-factory/contracts/storage-alerts";
import { globalFlagCodec, userFlagCodec } from "@nd-factory/contracts/rows/saas";
import { userCodec } from "@nd-factory/contracts/rows/users";
import { retiredWordsIn } from "@nd-factory/contracts/wording";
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
import { type Message, messageText, pushTitle, slackPlain } from "../../src/modules/notices/text.ts";
import { delegation, human, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// 人を待つものができてから、登録した通知先に届くまで。振り分け・本物のハンドラー・送る関数を偽の表の上で動かし、外への要求だけを差し替える

const ORIGIN = "https://app.example.com";
// 秘密の形の見本をそのまま書かない
const SLACK_URL = ["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/");
const VAPID = generateVAPIDKeys();
const ISSUE_TITLE = "社外に出せない課題の題";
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
  const github = realGithub ?? ({ pullRequest } as unknown as GithubApp);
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
  return { w, pull, pullReads: () => pullRequest.mock.calls.length, secrets, sent, status, lines, rows, add, slack, deliver, digest, requestApproval, leave };
}

// ID を 1 つ作り、その ID の時刻から始める。ID の単調性の状態はモジュールに 1 つあるため、世界を作り直して時計を戻すと、
// 通知の ID の時刻だけが前のテストの時刻に残り、本番の 1 つの実行環境では起きない長さだけ発生の時刻より進む
function setupLater() {
  const s = setup();
  s.w.now.ms = idEpochMs(newId("ntc", s.w.clock));
  return s;
}

describe("所有PC のストレージの通知（#1763）", () => {
  const FACTS: StorageNoticeFacts = { notice: "stop", machine_name: "acme-pc", free_bytes: 3_000_000_000, forecast_seconds: null, top: [{ name: "outside", bytes: 300_000_000_000 }] };
  const seedStorageNotice = (s: ReturnType<typeof setup>, notice: NonNullable<NoticeRow["storage"]>["notice"] = FACTS.notice) =>
    s.w.table.seed("notices", writeRow(noticeCodec, { schema_version: 1, version: 1, incarnation: INC, notice_id: `ntc_${uuid(0x5701)}`, user_id: OWNER, kind: "storage", target_id: MCH, storage: { ...FACTS, notice }, occurred_at: new Date(s.w.now.ms).toISOString(), deliveries: {} }));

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
    expect(phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer)).toEqual({ title: "acme-pc のストレージ", body: text.body, url, tag: MCH, kind: "storage" });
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
    expect(phone.open(push?.body as Buffer)).toEqual({ title: `承認: ${ISSUE_TITLE}`, body: "要求の承認（#12）。CI は通過し、今承認できます", url: `${url}&via=web_push`, tag: notice?.["target_id"], kind: "approval" });
    // 設定が切なら、本文は何を承認するか・課題の番号・CI の 1 文と ID だけの URL で、名前も Issue の題も持たない
    const slack = s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "";
    expect(JSON.parse(slack)).toEqual({ text: `要求の承認（#12）。CI は通過し、今承認できます\n${url}&via=slack` });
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
    expect(opened.body).toBe("要求の承認（#12）。CI は通過し、今承認できます\nacme-web");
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
    const [row] = s.rows();
    s.w.table.seed("notices", { ...row, issue_title: "🚀".repeat(128) } as never);
    s.w.table.seed("projects", { ...s.w.table.row("projects", { pk: `PROJECT#${PRJ}`, sk: "PROJECT" }), name: "名".repeat(2_000) } as never);
    await s.deliver();
    const body = s.sent[0]?.body as Buffer;
    expect(body.length).toBeLessThanOrEqual(4_096);
    expect((phone.open(body) as { body: string }).body).toContain(`${"名".repeat(39)}… / ${"🚀".repeat(79)}…`);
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

describe("承認の通知に、何を承認するかと CI を載せる（#1106）", () => {
  it("リリースの確認は版と CI の状態を 1 行目に、変わる動作の 1 文を詳しい内容を出す通知先の 2 行目に載せる", async () => {
    const s = setup();
    const phone = device();
    await s.add({ ...phone.item, show_details: true });
    await s.slack();
    const behavior_change = { state: "known", before: "決まり文句だけを送る", after: "何を承認するかと CI を送る" };
    await s.requestApproval(MCH, OWNER, { step: "release", material: { version: "v0.0.11", behavior_change } });
    expect(s.rows()).toMatchObject([{ approval: { gate: "release", ci: "passed", version: "v0.0.11", behavior: "何を承認するかと CI を送る" } }]);
    await s.deliver();
    const opened = phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer) as { body: string };
    expect(opened.body).toBe("v0.0.11 のリリースの確認（#12）。CI は通過し、今承認できます\nacme-web / 何を承認するかと CI を送る");
    const slack = JSON.parse(s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "{}") as { text: string };
    // 版は NDF の文なので、Slack ではリンクとして読まれないよう点を見えない字で切る
    expect(slack.text.split("\n")[0]).toBe(`${slackPlain("v0.0.11")} のリリースの確認（#12）。CI は通過し、今承認できます`);
    // 詳しい内容を出さない通知先には、変わる動作の文を載せない
    expect(slack.text).not.toContain("何を承認するかと CI を送る");
  });

  it("PR の無い要求の承認は、CI の対象が無いと示す", async () => {
    const s = setup();
    await s.slack();
    await s.requestApproval(MCH, OWNER, { pr: null });
    await s.deliver();
    expect(s.rows()).toMatchObject([{ approval: { gate: "requirement", ci: "none" } }]);
    expect(JSON.parse(String(s.sent[0]?.body)).text.split("\n")[0]).toBe("要求の承認（#12）。CI の対象が無く、今承認できます");
  });
});

describe("通知の文（#606）", () => {
  const MERGE = { gate: "merge", ci: "passed" } as const;
  const message = (kind: Message["kind"], issues: number[], title?: string, approval: Message["approval"] = kind === "approval" ? MERGE : undefined): Message => ({
    kind,
    url: ORIGIN,
    tag: "t",
    issues,
    ...(approval === undefined ? {} : { approval }),
    details: { project: "acme-web", title },
  });
  const same = (text: string) => text;

  it.each([
    ["ja", "approval", [123], "本番へのマージの承認（#123）。CI は通過し、今承認できます"],
    ["ja", "question", [123], "質問への回答を待っています（#123）"],
    ["ja", "sprint_stopped", [123, 4], "Issue が停止しました（#123 ほか 1 件）。続きから再開するには確認が必要です"],
    ["ja", "sprint_finished", [123, 4, 5], "スプリントが終わりました（#123 ほか 2 件）"],
    ["en", "approval", [123], "Approval to merge to production (#123). CI passed; you can approve now"],
    ["en", "question", [123], "A question is waiting for your reply (#123)"],
    ["en", "sprint_stopped", [123, 4], "Work has stopped (#123 and 1 more). Check it before you resume"],
    ["en", "sprint_finished", [123, 4, 5], "The sprint has finished (#123 and 2 more)"],
  ] as const)("%s の %s は、設定が切なら何を決めるか・課題の番号・今できるかだけを示す", (language, kind, issues, text) => {
    for (const plain of [same, slackPlain]) {
      expect(messageText(message(kind, [...issues], ISSUE_TITLE), language, {}, plain)).toBe(text);
      expect(messageText(message(kind, [...issues], ISSUE_TITLE), language, { show_details: false }, plain)).toBe(text);
      expect(messageText(message(kind, [...issues], ISSUE_TITLE), language, { show_details: true }, same)).toBe(`${text}\nacme-web / ${ISSUE_TITLE}`);
    }
  });

  it.each([...noticeKind.options, "test" as const])("ja の %s の文に、言い換えた前の語（#690）が残っていない", (kind) => {
    expect(retiredWordsIn(messageText(message(kind, [123, 4]), "ja", {}, same))).toEqual([]);
  });

  it.each([
    ["ja", { gate: "requirement", ci: "none" }, "要求の承認（#7）。CI の対象が無く、今承認できます"],
    ["en", { gate: "requirement", ci: "none" }, "Requirement approval (#7). No CI to wait for; you can approve now"],
    ["ja", { gate: "design", ci: "none" }, "設計の承認（#7）。CI の対象が無く、今承認できます"],
    ["ja", { gate: "merge", ci: "passed" }, "本番へのマージの承認（#7）。CI は通過し、今承認できます"],
    ["ja", { gate: "release", ci: "passed", version: "v0.0.11" }, "v0.0.11 のリリースの確認（#7）。CI は通過し、今承認できます"],
    ["ja", { gate: "release", ci: "none" }, "リリースの確認（#7）。CI の対象が無く、今承認できます"],
    ["ja", { gate: "release_pull", ci: "passed", version: "v0.0.11" }, "v0.0.11 のリリースの PR のマージの承認（#7）。CI は通過し、今承認できます"],
    ["ja", { gate: "issue_request", ci: "none" }, "起票の依頼（#7）。CI の対象が無く、今回答できます"],
    ["ja", { gate: "other", ci: "passed" }, "その他の質問（#7）。CI は通過し、今回答できます"],
    ["en", { gate: "other", ci: "passed" }, "Other question (#7). CI passed; you can answer now"],
    ["en", { gate: "design", ci: "none" }, "Design approval (#7). No CI to wait for; you can approve now"],
    ["en", { gate: "release", ci: "passed", version: "v0.0.11" }, "Approval to release v0.0.11 (#7). CI passed; you can approve now"],
    ["en", { gate: "release_pull", ci: "passed", version: "v0.0.11" }, "Approval to merge the release pull request for v0.0.11 (#7). CI passed; you can approve now"],
  ] as const)("%s の承認の 1 行目は、何を承認するかと CI の状態を示す（#1106）: %j", (language, approval, text) => {
    expect(messageText(message("approval", [7], ISSUE_TITLE, approval), language, {}, same)).toBe(text);
  });

  it("詳しい内容を出す通知先にだけ、承認資料の変わる動作の 1 文を題の後に載せる（#1106）", () => {
    const approval = { ...MERGE, behavior: "通知の 1 行目に承認の種類と CI が入る" };
    expect(messageText(message("approval", [7], ISSUE_TITLE, approval), "ja", { show_details: true }, same)).toBe(`本番へのマージの承認（#7）。CI は通過し、今承認できます\nacme-web / ${ISSUE_TITLE} / ${approval.behavior}`);
    expect(messageText(message("approval", [7], ISSUE_TITLE, approval), "ja", {}, same)).not.toContain(approval.behavior);
  });

  it("番号の無い前の版の通知と、題の無い通知でも文が崩れない", () => {
    expect(messageText({ kind: "approval", url: ORIGIN, tag: "t" }, "ja", { show_details: true }, same)).toBe("承認の依頼");
    expect(messageText(message("approval", [1]), "ja", { show_details: true }, same)).toBe("本番へのマージの承認（#1）。CI は通過し、今承認できます\nacme-web");
  });

  // 通知の題（#1329・#2288）。文言は docs/nd-factory/detail/decisions.md の「通知」の表が出典
  it.each([
    ["ja", "approval", MERGE, "承認: 依頼の題", "承認: 本番へのマージの承認"],
    ["ja", "approval", { gate: "other", ci: "passed" }, "質問: 依頼の題", "質問: その他の質問"],
    ["ja", "question", undefined, "質問: 依頼の題", "質問: nd-factory"],
    ["ja", "verification", undefined, "検証依頼: 依頼の題", "検証依頼: nd-factory"],
    ["en", "approval", MERGE, "Approval: 依頼の題", "Approval: Approval to merge to production"],
    ["en", "question", undefined, "Question: 依頼の題", "Question: nd-factory"],
  ] as const)("%s の %s の通知の題は依頼の題にし、依頼の題を持たない（仕事のリポジトリの依頼）なら何を決めるかにする", (language, kind, approval, titled, plain) => {
    const m = message(kind, [7], ISSUE_TITLE, approval);
    expect(pushTitle({ ...m, details: { project: undefined, title: undefined, subject: "依頼の題" } }, language)).toBe(titled);
    expect(pushTitle(m, language)).toBe(plain);
  });

  // 印の文言は docs/nd-factory/detail/decisions.md の「通知」が出典（#3721）
  it.each([
    ["ja", MERGE, "【再承認依頼】承認: "],
    ["ja", { gate: "requirement", ci: "none" }, "【再承認依頼】承認: "],
    ["en", MERGE, "[Re-approval request] Approval: "],
  ] as const)("%s の承認を取り直す依頼の通知の題は、長い題でも頭の印を切らない: %j", (language, approval, head) => {
    const m: Message = { ...message("approval", [7], ISSUE_TITLE, approval), details: { project: undefined, title: undefined, subject: "長い題".repeat(100) } };
    const plain = pushTitle(m, language);
    expect(pushTitle({ ...m, reasked: true }, language)).toBe(`${head}${plain.slice(plain.indexOf(": ") + 2)}`);
  });

  it.each([["main と衝突した", true], [null, false]] as const)("もう一度承認を求めた理由が %s のとき、Web Push と Slack の頭の印の有無は %s", async (reask, marked) => {
    const s = setup();
    const phone = device();
    await s.add(phone.item);
    await s.slack();
    await s.requestApproval(MCH, OWNER, { reask });
    await s.deliver();
    const { title } = phone.open(s.sent.find((r) => r.url === phone.item.endpoint)?.body as Buffer) as { title: string };
    const { text } = JSON.parse(s.sent.find((r) => r.url === SLACK_URL)?.body.toString() ?? "") as { text: string };
    expect([title, text].map((said) => said.startsWith("【再承認依頼】"))).toEqual([marked, marked]);
  });

  it.each(["test", "digest", "sprint_finished", "sprint_stopped", "cap_reached"] as const)("依頼でない %s の通知の題はサービスの名前にする", (kind) => {
    expect(pushTitle({ ...message(kind, [7]), details: { project: "p", title: "t", subject: "依頼の題" } }, "ja")).toBe("nd-factory");
  });

  it("題の改行と見えない文字は空白にし、Slack では書式・メンション・リンクとして読まれる文字を残さない", () => {
    const title = "一行目\r\n二行目\u2028\u202e<!channel> <@U1> <https://evil.example.com|押す> @here *太* _斜_ ~消~ `code` https://evil.example.com ops@example.com &lt;";
    const text = (plain: (text: string) => string) => messageText(message("approval", [1], title.slice(0, 78)), "ja", { show_details: true }, plain).split("\n");
    expect(text(same)).toHaveLength(2);
    expect(text(same)[1]).toContain("一行目 二行目 <!channel>");
    expect(text(slackPlain)).toHaveLength(2);
    const plain = slackPlain(title);
    expect(plain).not.toMatch(/[<>*_~`@]|https?:\/\/|example\.com|&(?!amp;)/);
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
    expect(slackTexts(s)).toEqual([`要求の承認（#12）。CI は通過し、今承認できます\n${ORIGIN}/approvals?item=approval%3A${String(s.rows()[0]?.["target_id"])}&notice=${String(s.rows()[0]?.["notice_id"])}&via=slack`]);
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
    expect(slackTexts(s)[0]).toMatch(/^要求の承認（#12）。/);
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
    expect(slackTexts(s)).toEqual([expect.stringMatching(/^要求の承認（#12）。/)]);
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
