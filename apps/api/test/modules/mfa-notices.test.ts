import { MFA_RECENT_CHANGES_MAX, mfaSummaryKey } from "@nd-factory/contracts/rows/mfa";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type DestinationRow, destinationCodec } from "@nd-factory/contracts/rows/notices";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import { createLogger } from "@nd-factory/core/log";
import type { DynamoDBStreamEvent } from "aws-lambda";
import { type TOTP, URI } from "otpauth";
import { describe, expect, it } from "vitest";
import { createNotifyHandler } from "../../src/entries/notify-fn.ts";
import { type Language, type Message, noticeText } from "../../src/modules/notices/text.ts";
import { featureFlagsOf } from "../../src/modules/saas/flags.ts";
import { createDirectCipher } from "../../src/modules/secrets/encrypt.ts";
import { fakeKms } from "./fake-kms.ts";
import { fakePasskey } from "./fake-passkey.ts";
import { human, INC, OWNER, type Result, T0, uuid, world } from "./world.ts";

// 多要素認証の変更を本人に知らせる（docs/nd-factory/mfa.md の「知らせと記録」）。本物のハンドラーが書いた通知の行を本物の送る関数に渡し、通知先への送信だけを差し替える

type Human = Extract<Principal, { kind: "human" }>;
const ME = human(OWNER) as Human;
const OTHER: Human = { ...ME, sessionId: "session-2" };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ORIGIN = "https://app.example.com";
const iso = (ms: number) => new Date(ms).toISOString();

type Sent = { readonly to: DestinationRow["kind"]; readonly message: Message };

function setup({ language = "ja" as Language } = {}) {
  const cipher = createDirectCipher("acme-key", fakeKms().client);
  const w = world({ cipher, webOrigin: ORIGIN });
  const log = createLogger({ request_id: "-", fn: "test", endpoint: "user" }, () => {});
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "mfa", on: true, updated_at: iso(T0) }));
  const user = w.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" })!;
  w.table.seed("users", { ...user, language, time_zone: "Asia/Tokyo" });
  // Slack は、まとめて受け取る通知先にする。多要素認証の変更は待たせない
  for (const [n, kind] of (["web_push", "slack"] as const).entries()) {
    const row = { schema_version: 1 as const, version: 1, incarnation: INC, destination_id: `dst_${uuid(0xd0 + n)}`, user_id: OWNER, kind, secret_name: "acme", fingerprint: String(n).repeat(64), last4: "ab01", state: "active" as const, digest: kind === "slack", created_at: iso(T0) };
    w.table.seed("notices", writeRow(destinationCodec, row));
  }
  const sent: Sent[] = [];
  const notices = () => w.table.rows("notices").filter((row) => String(row["sk"]).startsWith("NOTICE#"));
  /** 表のストリームと同じに、通知の行を送る関数へ渡す。送り終えた行は、もう送らない */
  const deliver = async () => {
    const send = async (to: DestinationRow, message: Message) => {
      sent.push({ to: to.kind, message });
      return "sent" as const;
    };
    const deps = { db: w.db, github: null, clock: createClock(() => w.now.ms), log, send, flags: featureFlagsOf(w.db, w.clock, log), webOrigin: ORIGIN };
    await createNotifyHandler(() => deps)({ Records: notices().map((r) => ({ eventName: "INSERT", dynamodb: { Keys: { pk: { S: r["pk"] }, sk: { S: r["sk"] } } } })) } as DynamoDBStreamEvent);
  };
  /** ここまでに作られた通知を送り、新しく送った文を通知先ごとに返す */
  const told = async () => {
    const before = sent.length;
    await deliver();
    return sent.slice(before).map(({ to, message }) => ({ to, url: message.url, text: noticeText(message, language, { kind: to, show_details: false }) }));
  };
  const band = async (who: Human) => ((await w.read(who, "mfa_methods.list", {})).items[0] as { recent_changes: { at: string; change: Record<string, unknown> }[] }).recent_changes;

  const registerPasskey = async (who: Human, name = "Mac の Chrome") => {
    const key = fakePasskey();
    const { item } = await w.call(who, "mfa_challenges.create", { purpose: "register_passkey" });
    const added = await w.call(who, "mfa_methods.create", { kind: "passkey", challenge_id: item["challenge_id"], name, response_json: key.register(String(item["options_json"])) });
    return { key, method_id: String(added.item["method_id"]), codes: (added.item["recovery_codes"] ?? []) as string[] };
  };
  const registerApp = async (who: Human) => {
    const { item } = await w.call(who, "mfa_challenges.create", { purpose: "register_totp" });
    const app = URI.parse(String(item["otpauth_uri"])) as TOTP;
    const code = app.generate({ timestamp: w.now.ms });
    await w.call(who, "mfa_methods.create", { kind: "totp", challenge_id: item["challenge_id"], name: "認証アプリ", code });
    w.now.ms += 30_000;
    return { app, code };
  };
  const enter = (code: string, who: Human = ME) => w.call(who, "mfa_confirmations.create", { kind: "totp", code });
  const fail = async (app: TOTP, times: number): Promise<Result> => {
    const near = [-1, 0, 1].map((n) => app.generate({ timestamp: w.now.ms + n * 30_000 }));
    const wrong = ["000000", "111111", "222222", "333333"].find((code) => !near.includes(code))!;
    let last: Result | undefined;
    for (let n = 0; n < times; n += 1) last = await enter(wrong);
    return last!;
  };
  const setFailures = (failed_codes: number) => w.table.seed("users", { ...w.table.row("users", mfaSummaryKey({ user_id: OWNER }))!, failed_codes, codes_locked_until: null });
  return { ...w, notices, told, band, registerPasskey, registerApp, enter, fail, setFailures };
}

/** 同じ文が、Web Push と Slack の両方に 1 回ずつ届く */
const toBoth = (body: string) => ["web_push", "slack"].map((to) => ({ to, url: `${ORIGIN}/me?item=mfa`, text: { title: "多要素認証: 変更がありました", body } }));

describe("本人に知らせる変更", () => {
  it.each([
    ["手段の追加", async (w: ReturnType<typeof setup>) => void (await w.registerPasskey(ME, "iPhone")), "パスキー「iPhone」が登録されました。", { kind: "method_added", method: { kind: "passkey", name: "iPhone" } }],
    ["手段の削除", async (w: ReturnType<typeof setup>, { method_id }: { method_id: string }) => void (await w.read(ME, "mfa_methods.delete", { method_id })), "パスキー「Mac の Chrome」が削除されました。", { kind: "method_deleted", method: { kind: "passkey", name: "Mac の Chrome" } }],
    ["控えのコードの使用", async (w: ReturnType<typeof setup>, { codes }: { codes: string[] }) => void (await w.call(ME, "mfa_recoveries.create", { code: codes[0] })), "控えのコードが使われました。", { kind: "recovery_code_used" }],
    ["控えのコードの作り直し", async (w: ReturnType<typeof setup>) => void (await w.call(ME, "mfa_recovery_codes.create", {})), "控えのコードが再作成されました。", { kind: "recovery_codes_created" }],
  ])("%sを、何がいつ起きたかと設定を開くリンクで両方の通知先へ送り、ほかのサインインの帯にだけ出す", async (_name, act, text, change) => {
    const w = setup();
    const first = await w.registerPasskey(ME);
    await w.told();
    w.now.ms = Date.parse("2027-01-02T01:05:00.000Z");
    // 2 時間を過ぎているので、確かめ直してから変える
    const { item } = await w.call(ME, "mfa_challenges.create", { purpose: "confirm_passkey" });
    await w.call(ME, "mfa_confirmations.create", { kind: "passkey", challenge_id: item["challenge_id"], response_json: first.key.confirm(String(item["options_json"])) });
    await act(w, first);

    expect(await w.told()).toEqual(toBoth(`2027/01/02 10:05 JST: ${text}`));
    expect((await w.band(OTHER))[0]).toEqual({ at: iso(w.now.ms), change });
    expect(await w.band(ME)).toEqual([]);
  });

  it("続けての失敗で 24 時間止めたことを、また受ける時刻と一緒に知らせる", async () => {
    const w = setup();
    const { app } = await w.registerApp(ME);
    await w.told();
    w.setFailures(5);
    w.now.ms = Date.parse("2027-01-02T01:05:00.000Z");
    expect(await w.fail(app, 5)).toMatchObject({ reason: "code_locked" });
    expect(await w.told()).toEqual(toBoth("2027/01/02 10:05 JST: コードの失敗が続いたため、認証アプリのコードを 2027/01/03 10:05 JST まで受け付けません。"));
    expect((await w.band(OTHER))[0]).toEqual({ at: iso(w.now.ms), change: { kind: "codes_locked", locked_until: iso(w.now.ms + DAY) } });
  });

  it("続けて 100 回に達し、パスキーか控えのコードで通るまで止めたことを知らせる", async () => {
    const w = setup();
    const { app } = await w.registerApp(ME);
    await w.told();
    w.setFailures(99);
    w.now.ms = Date.parse("2027-01-02T01:05:00.000Z");
    expect(await w.fail(app, 1)).toMatchObject({ reason: "code_locked", locked_until: null });
    expect(await w.told()).toEqual(toBoth("2027/01/02 10:05 JST: コードの失敗が続いたため、認証アプリのコードを、パスキーか控えのコードで確認するまで受け付けません。"));
    expect((await w.band(OTHER))[0]).toEqual({ at: iso(w.now.ms), change: { kind: "codes_locked", locked_until: null } });
  });

  it("英語を選んだ人には英語で送る", async () => {
    const w = setup({ language: "en" });
    await w.registerPasskey(ME, "iPhone");
    expect((await w.told())[0]?.text).toMatchObject({ title: "Multi-factor authentication changed", body: expect.stringContaining('Passkey "iPhone" was added.') });
  });
});

describe("知らせないもの", () => {
  it("追加認証の成功・失敗と、15 分止めたことは、通知も帯も作らない", async () => {
    const w = setup();
    const { app } = await w.registerApp(ME);
    const before = { notices: w.notices().length, band: await w.band(OTHER) };
    expect(await w.enter(app.generate({ timestamp: w.now.ms }))).toMatchObject({ ok: true });
    w.now.ms += MINUTE;
    expect(await w.fail(app, 1)).toMatchObject({ reason: "code_invalid" });
    expect(await w.fail(app, 4)).toMatchObject({ reason: "code_locked", locked_until: iso(w.now.ms + 15 * MINUTE) });
    expect({ notices: w.notices().length, band: await w.band(OTHER) }).toEqual(before);
  });

  it("6 桁のコード・控えのコード・認証アプリのキーを、通知の行・送る文・帯に含めない", async () => {
    const w = setup();
    const { codes } = await w.registerPasskey(ME);
    const { app, code } = await w.registerApp(ME);
    const made = (await w.call(ME, "mfa_recovery_codes.create", {})).item["recovery_codes"] as string[];
    await w.call(ME, "mfa_recoveries.create", { code: made[0] });
    const told = await w.told();
    // 4 つの変更が 2 つの通知先へ
    expect(told).toHaveLength(8);
    // 通知の ID と時刻の数字に、6 桁のコードが偶然重ならないよう、文の材料だけを見る
    const kept = JSON.stringify([w.notices().map((row) => row["mfa"]), told.map(({ text }) => text.body.slice(text.body.indexOf("JST"))), (await w.band(OTHER)).map(({ change }) => change)]);
    for (const secret of [...codes, ...made, code, app.secret.base32]) expect(kept).not.toContain(secret);
  });
});

describe("帯に出す変更", () => {
  it("次の変更があっても前の変更を残し、新しい順に上限まで返す", async () => {
    const w = setup();
    await w.registerPasskey(ME);
    for (let n = 0; n < MFA_RECENT_CHANGES_MAX; n += 1) {
      w.now.ms += MINUTE;
      await w.call(ME, "mfa_recovery_codes.create", {});
      if (n === 0) expect((await w.band(OTHER)).map(({ change }) => change["kind"])).toEqual(["recovery_codes_created", "method_added"]);
    }
    const shown = await w.band(OTHER);
    expect(shown).toHaveLength(MFA_RECENT_CHANGES_MAX);
    expect(shown[0]?.at).toBe(iso(w.now.ms));
  });

  it("90 日を過ぎた変更は返さない", async () => {
    const w = setup();
    await w.registerPasskey(ME);
    w.now.ms += 90 * DAY - 1;
    expect(await w.band(OTHER)).toHaveLength(1);
    w.now.ms += 1;
    expect(await w.band(OTHER)).toEqual([]);
  });
});
