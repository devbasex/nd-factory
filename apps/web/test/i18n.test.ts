import { itemReasonsOf } from "@nd-factory/contracts/operation";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { REQUEST_REASONS } from "@nd-factory/contracts/reasons";
import { avoidedPhrasesIn, retiredWordsIn } from "@nd-factory/contracts/wording";
import { describe, expect, it } from "vitest";
import { formatDate, formatDateTime, formatMoney, formatNumber, formatRelative, formatElapsed, formatAgo, formatBytes, formatShortDateTime } from "../src/i18n/format.ts";
import { LOCALE_KEY, pickLocale, saveLocale, savedLocale } from "../src/i18n/locales.ts";
import { en, ja } from "../src/i18n/messages.generated.ts";
import { createTranslator, type MessageKey, reasonKey, TERM_IDS } from "../src/i18n/translate.ts";

function keys(value: unknown, prefix = ""): string[] {
  if (typeof value === "string") return [prefix];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k));
}

describe("pickLocale", () => {
  it("アカウントの設定が最優先", () => {
    expect(pickLocale("en", ["ja-JP"])).toBe("en");
  });
  it("ブラウザーの言語を地域を落として引く", () => {
    expect(pickLocale(null, ["fr-FR", "en-US"])).toBe("en");
    expect(pickLocale(null, ["ja-JP"])).toBe("ja");
  });
  it("どれも対応外なら ja", () => {
    expect(pickLocale("de", ["fr"])).toBe("ja");
    expect(pickLocale(null, [])).toBe("ja");
  });
});

describe("createTranslator", () => {
  it("言語を替えると文言が翻訳のファイルの文に変わる", () => {
    expect(createTranslator("ja")("common.retry")).toBe(ja.common.retry);
    expect(createTranslator("en")("common.retry")).toBe(en.common.retry);
    expect(ja.common.retry).not.toBe(en.common.retry);
  });
  it("差し込みと複数の形を解く", () => {
    const t = createTranslator("en");
    expect(t("offline.pending", { count: 1 })).toBe("1 operation waiting to be confirmed");
    expect(t("offline.pending", { count: 0 })).toBe("0 operations waiting to be confirmed");
    expect(createTranslator("ja")("offline.lastReceived", { time: "10:00" })).toContain("10:00");
  });
  it("無い理由のコードは汎用の文のキーを引く", () => {
    expect(reasonKey("store_unavailable")).toBe("errors.reason.store_unavailable");
    expect(reasonKey("http_599")).toBe("errors.reason.unknown");
    expect(reasonKey("toString")).toBe("errors.reason.unknown");
  });
  it("ja と en のキーの集合が一致する", () => {
    expect(keys(en).sort()).toEqual(keys(ja).sort());
  });
});

const textAt = (messages: unknown, key: string) => key.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], messages) as string;
const LOCALES = [
  ["ja", ja],
  ["en", en],
] as const;

describe("ビギナーモードの文（#1707）", () => {
  it.each(LOCALES)("%s: beginner に同じキーがあればその文を、無ければ今の文を引く。通常モードは今の文のまま", (locale, messages) => {
    const beginner = createTranslator(locale, "beginner");
    expect(beginner("errors.reason.unavailable")).toBe(messages.beginner.errors.reason.unavailable);
    expect(beginner("common.retry")).toBe(messages.common.retry);
    expect(createTranslator(locale)("errors.reason.unavailable")).toBe(messages.errors.reason.unavailable);
  });

  it.each(LOCALES)("%s: 語は、並べて書く言い方で差し込む", (locale, messages) => {
    const text = createTranslator(locale, "beginner")("screens.setup.steps.github.lead");
    expect(text).toContain(messages.terms.repository.paired);
    expect(text).not.toContain("{{");
  });

  it.each(LOCALES)("%s: beginner が持つのは今の文にあるキーだけで、文が違い、差し込みは今の文にあるものか語の表の語だけ", (_locale, messages) => {
    const base = new Set(keys({ ...messages, beginner: {} }));
    const names = (text: string) => [...text.matchAll(/\{\{(\w+)\}\}/g)].map((hit) => hit[1]!);
    const known = TERM_IDS.map((id) => `term_${id}`);
    const own = keys(messages.beginner);
    expect(own.filter((key) => !base.has(key) || textAt(messages, key) === textAt(messages.beginner, key))).toEqual([]);
    expect(own.flatMap((key) => names(textAt(messages.beginner, key)).filter((name) => !known.includes(name) && !names(textAt(messages, key)).includes(name)))).toEqual([]);
  });

  it.each(LOCALES)("%s: 並べて書く言い方は、専門の語を消さない", (locale) => {
    const t = createTranslator(locale);
    const part = (id: string, name: string) => t(`terms.${id}.${name}` as MessageKey).toLowerCase();
    expect(TERM_IDS.filter((id) => !part(id, "paired").includes(part(id, "name")))).toEqual([]);
  });
});

describe("書かない言い方（#1707）", () => {
  it.each(LOCALES)("%s のどの文言にも、書かない言い方が無い", (locale, messages) => {
    expect(keys(messages).flatMap((key) => avoidedPhrasesIn(locale, textAt(messages, key)).map((hit) => `${key}: ${hit}`))).toEqual([]);
  });

  it.each(["それはできません。", "規約違反です。", "初心者の方には難しいですが", "簡単です", "ボタンを押すだけです", "許可するだけで使えます", "正しくは private です"])("「%s」を落とす", (text) => {
    expect(avoidedPhrasesIn("ja", text)).not.toEqual([]);
  });

  it.each(["コマンドを 1 つ実行するときだけです", "投稿するだけなら chat:write を選びます", "この会話は読むだけです"])("範囲を絞る「%s」は落とさない", (text) => {
    expect(avoidedPhrasesIn("ja", text)).toEqual([]);
  });

  it.each(["That can't be done", "This violates the terms.", "It is easy", "Just click Save"])("英語の「%s」を落とす", (text) => {
    expect(avoidedPhrasesIn("en", text)).not.toEqual([]);
  });
});

describe("ja の文言の言葉（#690）", () => {
  const t = createTranslator("ja");

  it("どの文言にも、言い換えた前の語が残っていない", () => {
    expect(keys(ja).flatMap((key) => retiredWordsIn(textAt(ja, key)).map((hit) => `${key}: ${hit}`))).toEqual([]);
  });

  it("所有PC のコンテナは「ndfコンテナ」と「その他のコンテナ」で出し、英語にも古い名前が残らない（#931）", () => {
    expect([t("settings.machines.containers"), t("settings.machines.devContainers.title")]).toEqual(["ndfコンテナ", "その他のコンテナ"]);
    expect([en.settings.machines.containers, en.settings.machines.devContainers.title]).toEqual(["ndf containers", "Other containers"]);
    expect(JSON.stringify(en)).not.toMatch(/dev containers?\b/i);
  });

  it("表示のみのコンテナを「ndfコンテナ」と呼ぶ文を、日本語にも英語にも残さない（#956）", () => {
    const texts = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as object).flatMap(texts));
    expect(texts(ja).filter((text) => text.includes("ndfコンテナ") && text.includes("表示のみ"))).toEqual([]);
    expect(texts(en).filter((text) => /ndf container/i.test(text) && /view only/i.test(text))).toEqual([]);
    expect(t("local.session.devContainerReadOnly")).toMatch(/^このコンテナの会話は表示のみです/);
    expect(t("errors.reason.local_machine_read_only")).toMatch(/^このコンテナの会話は表示のみです/);
    expect(t("settings.machines.devContainers.steps.read")).not.toContain("ndfコンテナ");
  });

  it("委任は、日本語でも英語でも Personal Access Token の名前で出し、前の名前を残さない（#958）", () => {
    expect([t("settings.me.delegations"), t("screens.me.delegations.title"), t("screens.me.link.remaining.delegations")]).toEqual(Array(3).fill("Personal Access Token"));
    expect([t("screens.me.delegations.issue"), t("screens.me.delegations.revokeTitle")]).toEqual(["Personal Access Token を発行", "Personal Access Token を取り消す"]);
    expect([en.settings.me.delegations, en.screens.me.delegations.title]).toEqual(Array(2).fill("Personal access tokens"));
    expect(t("screens.audit.items.delegation", { name: "acme", client: "acme-ci" })).toBe("acme の Personal Access Token（acme-ci）");
    const texts = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as object).flatMap(texts));
    expect(texts(en).filter((text) => /delegat/i.test(text))).toEqual([]);
  });

  it("サイドバーのパネルは「リポジトリ」の名前で出し、前の名前の「作業場所」と workspace をどの文にも残さない。Slack のワークスペースは除く（#2821）", () => {
    expect([t("frame.panels.workspace"), en.frame.panels.workspace]).toEqual(["リポジトリ", "Repositories"]);
    const texts = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as object).flatMap(texts));
    expect(texts(ja).filter((text) => text.includes("作業場所"))).toEqual([]);
    expect(texts(en).filter((text) => /workspace/i.test(text) && !/slack/i.test(text))).toEqual([]);
  });

  it("「捨てる」を使わず「破棄」で出す（#1066）", () => {
    const texts = (value: unknown): string[] => (typeof value === "string" ? [value] : Object.values(value as object).flatMap(texts));
    expect(texts(ja).filter((text) => text.includes("捨て"))).toEqual([]);
  });

  it("オーナーが決めた名前で出す", () => {
    expect([t("screens.team.roles.owner"), t("settings.team.roles.owner")]).toEqual(["オーナー", "オーナー"]);
    expect([t("screens.projectNew.github.title"), t("settings.team.github"), t("screens.setup.steps.github.title")]).toEqual(["GitHub App 連携", "GitHub App 連携", "GitHub App 連携"]);
    expect([t("screens.projectNew.github.install"), t("screens.projectNew.github.connect")]).toEqual(["GitHub App インストール", "GitHub App に接続"]);
    expect([t("routes.me.title"), t("settings.tabs.me"), en.routes.me.title, en.settings.tabs.me]).toEqual(["アカウント", "アカウント", "Account", "Account"]);
    expect([t("routes.machines.title"), t("settings.tabs.machines"), t("frame.account.machines"), t("screens.me.machines.title"), t("local.machines.title")]).toEqual(Array(5).fill("所有PC"));
  });

  it("同じものは、どのページでも同じ名前で出す", () => {
    expect([t("routes.audit.title"), t("settings.team.audit")]).toEqual(["監査ログ", "監査ログ"]);
    expect([t("screens.me.logins.title"), t("settings.me.logins")]).toEqual(["サインイン方法", "サインイン方法"]);
    expect(t("screens.approvalDetail.items.issues")).toBe("Issue");
  });
});

// ページ R1・R9・R14 のエラーの案内は、理由のコードごとの文を引く。#4 の 21 操作が返しうるコード（要求全体の失敗を含む）の
// 文が片方の翻訳ファイルに無いと、その言語では汎用の文になる（#4 の受け入れ条件 81）
describe("#4 の 21 操作の理由のコードの文", () => {
  const operations = OPERATIONS.filter((op) => op.owner === "#4");
  const codes = [...new Set([...REQUEST_REASONS, ...operations.flatMap((op) => itemReasonsOf(op))].map((r) => r.code))];

  it("対象は 21 操作で、操作に固有の理由のコードを含む", () => {
    expect(operations).toHaveLength(21);
    expect(codes).toEqual(expect.arrayContaining(["last_owner", "last_login", "invitation_expired", "link_invalid", "session_ended", "too_many_teams", "team_has_projects"]));
  });

  it.each([
    ["ja", ja],
    ["en", en],
  ])("%s の翻訳ファイルに、どのコードの文もある", (_locale, messages) => {
    const texts: Record<string, string> = messages.errors.reason;
    expect(codes.filter((code) => !Object.hasOwn(texts, code) || texts[code]!.trim() === "")).toEqual([]);
  });
});

describe("日時・数・金額", () => {
  const iso = "2026-01-02T23:30:00.000Z";

  it("時刻帯で日付が替わる", () => {
    expect(formatDateTime(iso, { locale: "ja", timeZone: "UTC" })).toContain("2026/01/02");
    expect(formatDateTime(iso, { locale: "ja", timeZone: "Asia/Tokyo" })).toContain("2026/01/03");
  });
  it("同じ言語と時刻帯で、日時と日付だけは別の書式で出す", () => {
    const o = { locale: "ja", timeZone: "UTC" } as const;
    expect(formatDateTime(iso, o)).toContain("23:30");
    expect(formatDate(iso, o)).toBe("2026/01/02");
  });

  it("表の欄の短い日時は、利用者の時刻帯で今日なら時刻だけ、ほかの日は月日と時刻にする（#1319）", () => {
    const now = Date.parse("2026-01-02T12:00:00.000Z");
    expect(formatShortDateTime(iso, now, { locale: "ja", timeZone: "UTC" })).toBe("23:30");
    expect(formatShortDateTime(iso, now, { locale: "ja", timeZone: "Asia/Tokyo" })).toBe("01/03 08:30");
  });

  it("書式を作り置いても、言語と時刻帯ごとに分け、正しくない時刻帯は毎回投げる（#273）", () => {
    const iso = "2026-01-02T20:00:00.000Z";
    expect(formatDateTime(iso, { locale: "en", timeZone: "UTC" })).not.toBe(formatDateTime(iso, { locale: "ja", timeZone: "UTC" }));
    expect(formatDateTime(iso, { locale: "ja", timeZone: "UTC" })).toContain("2026/01/02");
    expect(() => formatDateTime(iso, { locale: "ja", timeZone: "Not/AZone" })).toThrow(RangeError);
    expect(() => formatDateTime(iso, { locale: "ja", timeZone: "Not/AZone" })).toThrow(RangeError);
  });
  it("24 時間以内は相対、ちょうど 24 時間までは相対で、それより前は日時", () => {
    const at = Date.parse(iso);
    const o = { locale: "en", timeZone: "UTC" } as const;
    expect(formatRelative(iso, at + 3 * 60_000, o)).toBe("3 minutes ago");
    expect(formatRelative(iso, at + 5 * 3_600_000, o)).toBe("5 hours ago");
    expect(formatRelative(iso, at + 86_400_000, o)).toBe("24 hours ago");
    expect(formatRelative(iso, at + 86_400_001, o)).toBe(formatDateTime(iso, o));
  });

  it("一覧の行の時刻は、24 時間からは日数にする", () => {
    const o = { locale: "ja", timeZone: "UTC" } as const;
    const iso = "2026-01-02T03:04:05.000Z";
    const after = (ms: number) => formatAgo(iso, Date.parse(iso) + ms, o);
    expect([after(59_000), after(60_000), after(3_600_000), after(86_399_999), after(86_400_000), after(30 * 86_400_000)]).toEqual(["59 秒前", "1 分前", "1 時間前", "23 時間前", "1 日前", "30 日前"]);
  });
  it("言語ごとに数と金額を出し、通貨の無い金額は null", () => {
    expect(formatNumber(1234567.5, "en")).toBe("1,234,567.5");
    expect([0, 1023, 1536, 180 * 1024 ** 2, 3000 * 1024 ** 3].map((n) => formatBytes(n, "en"))).toEqual(["0 bytes", "1,023 bytes", "1.5 kB", "180 MB", "3,000 GB"]);
    expect(formatMoney(1200, "JPY", "ja")).toMatch(/1,200/);
    expect(formatMoney(1200, "JPY", "ja")).not.toMatch(/\./);
    expect(formatMoney(12.5, "USD", "en")).toBe("$12.50");
    expect(formatMoney(12.5, null, "en")).toBeNull();
    expect(formatMoney(12.5, "", "en")).toBeNull();
  });
});

describe("待っている時間", () => {
  const now = Date.parse("2026-01-03T00:00:00.000Z");
  const ja = { locale: "ja" as const, timeZone: "UTC" };

  it("分・時間・日のうち、切り捨てて 1 以上になる最も大きい単位で出す", () => {
    expect(formatElapsed("2026-01-02T23:48:00.000Z", now, ja)).toBe("12 分");
    expect(formatElapsed("2026-01-02T01:00:00.000Z", now, ja)).toBe("23 時間");
    expect(formatElapsed("2025-12-31T00:00:00.000Z", now, ja)).toBe("3 日");
    expect(formatElapsed("2026-01-02T23:48:00.000Z", now, { locale: "en", timeZone: "UTC" })).toBe("12 minutes");
  });

  it("1 分に満たないときと、始まりが先の時刻のときは 0 分にする", () => {
    expect(formatElapsed("2026-01-02T23:59:30.000Z", now, ja)).toBe("0 分");
    expect(formatElapsed("2026-01-03T00:05:00.000Z", now, ja)).toBe("0 分");
  });
});

// 文言の出典は docs/nd-factory/session-pause.md の「言葉」。セッションの一時停止と見分ける
describe("PC の送信の一時停止の文言（#3005）", () => {
  const KEYS = ["local.notices.paused", "local.machines.state.paused", "local.machines.hiddenNote", "settings.machines.devContainers.notReportedHelp"] as const;

  it("PC の状態は「送信を一時停止中」「Sending paused」と出す", () => {
    expect(createTranslator("ja")("local.machines.state.paused")).toBe("送信を一時停止中");
    expect(createTranslator("en")("local.machines.state.paused")).toBe("Sending paused");
  });

  it("PC の一時停止に触れる案内は、どちらの言語でも、止まっているのが送信だと書く", () => {
    for (const key of KEYS) {
      expect(createTranslator("ja")(key)).toContain("送信を一時停止中");
      expect(createTranslator("en")(key)).toMatch(/sending (is |was )?paused/i);
    }
    expect(JSON.stringify(ja.settings.machines)).not.toMatch(/(?<!送信を)一時停止中/);
    expect(JSON.stringify(en.settings.machines)).toContain("check that sending is not paused");
  });

  it("工程の一時停止を指す英語の文言は、送信と書かない", () => {
    const text = JSON.stringify(en.local.rest);
    for (const words of ["Pause the running steps", "Steps not paused yet: {{names}}", "Steps not paused, handoffs not updated"]) expect(text).toContain(words);
    expect(text).not.toMatch(/sending/i);
  });
});

describe("端末に残す言語（条件 81）", () => {
  const memory = () => {
    const values = new Map<string, string>();
    return { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => void values.set(k, v), values };
  };

  it("残した言語を読み戻し、起動の pickLocale はブラウザーの言語より先に使う", () => {
    const storage = memory();
    expect(savedLocale(storage)).toBeNull();
    saveLocale(storage, "en");
    expect(storage.values.get(LOCALE_KEY)).toBe("en");
    expect(pickLocale(savedLocale(storage), ["ja-JP"])).toBe("en");
  });

  it("知らない値は null で、ブラウザーの言語へ進む", () => {
    const storage = memory();
    storage.setItem(LOCALE_KEY, "de");
    expect(savedLocale(storage)).toBeNull();
    expect(pickLocale(savedLocale(storage), ["ja-JP"])).toBe("ja");
  });

  it("読めない・書けない端末では投げずに続ける", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(savedLocale(broken)).toBeNull();
    expect(() => saveLocale(broken, "en")).not.toThrow();
  });
});
