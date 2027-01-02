import { type FrontNoticeKind, frontNoticeKind } from "@nd-factory/contracts/rows/local/front-watches";
import { readFileSync } from "node:fs";
import { NOTICE_BODY_MAX, NOTICE_TITLE_MAX, noticeWidth } from "@nd-factory/contracts/notice-text";
import { type ApprovalGate, approvalGate } from "@nd-factory/contracts/rows/decisions";
import { retiredWordsIn } from "@nd-factory/contracts/wording";
import { describe, expect, it } from "vitest";
import { type Language, type Message, noticeText, slackPlain } from "../../src/modules/notices/text.ts";

// 通知の文（#3980）。文言の出典は docs/nd-factory/detail/decisions.md の「通知先」の表

const LANGUAGES = ["ja", "en"] as const;
const TO = [
  { kind: "web_push", show_details: true },
  { kind: "web_push", show_details: false },
  { kind: "slack", show_details: true },
  { kind: "slack", show_details: false },
] as const;
const [PUSH_ON, PUSH_OFF, SLACK_ON, SLACK_OFF] = TO;
const ISSUE = "請求書の一括ダウンロードを追加する";

type Given = { readonly subject?: string; readonly title?: string; readonly behavior?: string; readonly version?: string; readonly issue?: number | null; readonly project?: string } & Pick<Message, "reasked" | "hidden" | "hold">;
function request(gate: ApprovalGate, { subject, title, behavior, version, issue = 214, project = "acme-web", ...rest }: Given = {}): Message {
  const kind = gate === "ask" ? "question" : gate === "verify" ? "verification" : "approval";
  const approval = { gate, ci: "none" as const, ...(version === undefined ? {} : { version }), ...(behavior === undefined ? {} : { behavior }) };
  return { kind, url: "https://app.example.com", tag: "t", issues: issue === null ? [] : [issue], ...(kind === "approval" ? { approval } : {}), details: { project, title, subject }, ...rest };
}

describe("依頼の通知の見本", () => {
  // 区分・材料・題・入の本文・切の端末の本文
  const SAMPLES: readonly (readonly [string, Message, string, string, string])[] = [
    ["作る前の承認（要求）", request("requirement", { subject: "請求書の一括保存を作るか", title: ISSUE, behavior: "請求書を 1 回で保存できます。" }), "承認: 請求書の一括保存を作るか", `acme-web: 承認するまで、作り始めません。請求書を 1 回で保存できます。（#214 ${ISSUE}）`, "承認するまで、作り始めません。（#214）"],
    ["作る前の承認（設計）", request("design", { subject: "一括保存をこの設計で作るか", title: ISSUE, behavior: "保存の形は ZIP になります。" }), "承認: 一括保存をこの設計で作るか", `acme-web: 承認するまで、作り始めません。保存の形は ZIP になります。（#214 ${ISSUE}）`, "承認するまで、作り始めません。（#214）"],
    ["本番へ出す承認", request("merge", { subject: "請求 API の修正を本番に出すか", title: "請求額が 1 円ずれる", behavior: "税の端数を切り捨てます。", issue: 231 }), "承認: 請求 API の修正を本番に出すか", "acme-web: 承認するまで、本番に出ません。税の端数を切り捨てます。（#231 請求額が 1 円ずれる）", "承認するまで、本番に出ません。（#231）"],
    ["公開する承認", request("release", { subject: "v1.4.0 を公開するか", version: "v1.4.0", issue: null }), "承認: v1.4.0 を公開するか", "acme-web: 承認するまで、公開されません。", "承認するまで、公開されません。"],
    ["リリースの PR の承認", request("release_pull", { subject: "v1.4.0 の変更を取り込むか", version: "v1.4.0", issue: 240 }), "承認: v1.4.0 の変更を取り込むか", "acme-web: 承認するまで、リリースが進みません。（#240）", "承認するまで、リリースが進みません。（#240）"],
    ["承認のやり直し", request("design", { subject: "一括保存を CSV に変えるか", title: ISSUE, behavior: "保存の形は CSV になります。", reasked: true }), "【再承認依頼】一括保存を CSV に変えるか", `acme-web: 承認するまで、作り始めません。保存の形は CSV になります。（#214 ${ISSUE}）`, "承認するまで、作り始めません。（#214）"],
    ["Issue を作る依頼", request("issue_request", { subject: "検索の不具合を Issue にするか", issue: null }), "質問: 検索の不具合を Issue にするか", "acme-web: 答えるまで、Issue は作られません。", "答えるまで、Issue は作られません。"],
    ["質問", request("ask", { subject: "締め日の初期値を月末にするか", title: ISSUE }), "質問: 締め日の初期値を月末にするか", `acme-web: 答えるまで、待っている作業は進みません。（#214 ${ISSUE}）`, "答えるまで、待っている作業は進みません。（#214）"],
    ["その他の質問", request("other", { subject: "締め日の初期値を月末にするか", title: ISSUE }), "質問: 締め日の初期値を月末にするか", `acme-web: 答えるまで、待っている作業は進みません。（#214 ${ISSUE}）`, "答えるまで、待っている作業は進みません。（#214）"],
    ["検証依頼", request("verify", { subject: "iPhone で通知が鳴るか", title: "iPhone の通知", issue: 198 }), "検証依頼: iPhone で通知が鳴るか", "acme-web: 結果を答えるまで、完了になりません。（#198 iPhone の通知）", "結果を答えるまで、完了になりません。（#198）"],
  ];

  it.each(SAMPLES)("%s: 題で決めることが、本文ですることと止まることが分かる。Web Push と Slack の入は同じ文", (_name, message, title, on, off) => {
    expect(noticeText(message, "ja", PUSH_ON)).toEqual({ title, body: on });
    expect(noticeText(message, "ja", SLACK_ON)).toEqual({ title, body: on });
    expect(noticeText(message, "ja", PUSH_OFF)).toEqual({ title, body: off });
  });

  it("英語も同じ順で組む", () => {
    const message = request("merge", { subject: "Ship the billing API fix?", title: "Off by one yen", behavior: "Tax fractions are rounded down", issue: 231 });
    expect(noticeText(message, "en", PUSH_ON)).toEqual({ title: "Approval: Ship the billing API fix?", body: "acme-web: Nothing ships until you approve. Tax fractions are rounded down. (#231 Off by one yen)" });
    expect(noticeText({ ...message, reasked: true }, "en", PUSH_OFF)).toEqual({ title: "[Re-approval request] Ship the billing API fix?", body: "Nothing ships until you approve. (#231)" });
  });

  it("Issue の題が題の「決めること」と同じなら、繰り返さない", () => {
    expect(noticeText(request("design", { subject: ISSUE, title: ISSUE }), "ja", PUSH_ON).body).toBe("acme-web: 承認するまで、作り始めません。（#214）");
  });
});

describe("中身を載せないときの文", () => {
  // 区分・日本語の題・英語の題・英語の本文の 1 文目
  const FIXED: readonly (readonly [ApprovalGate, string, string, string])[] = [
    ["requirement", "承認: この内容で作るか", "Approval: Build this?", "Work won't start until you approve."],
    ["design", "承認: この設計で作るか", "Approval: Build with this design?", "Work won't start until you approve."],
    ["merge", "承認: 変更を本番に出すか", "Approval: Ship to production?", "Nothing ships until you approve."],
    ["release", "承認: v1.4.0 を公開するか", "Approval: Publish v1.4.0?", "Nothing is published until you approve."],
    ["release_pull", "承認: v1.4.0 の変更を取り込むか", "Approval: Merge v1.4.0 changes?", "The release waits until you approve."],
    ["issue_request", "質問: Issue を作るか", "Question: Create an issue?", "No issue is created until you answer."],
    ["ask", "質問: あなたの答えが必要です", "Question: Your answer is needed", "The waiting work resumes after you answer."],
    ["other", "質問: あなたの答えが必要です", "Question: Your answer is needed", "The waiting work resumes after you answer."],
    ["verify", "検証依頼: 確認をお願いします", "Verification: Please check this", "This stays open until you report the result."],
  ];
  const SECRETS = { subject: "秘密の要約", title: "秘密の題", behavior: "秘密の変更", project: "秘密の名前", version: "v1.4.0" };

  it.each(FIXED)("%s: 切の Slack と、中身を載せない依頼のどの通知先でも、決まった題と「開くと…」にする", (gate, titleJa, titleEn, first) => {
    const message = request(gate, SECRETS);
    const hidden = { ...message, hidden: true };
    for (const [given, to] of [[message, SLACK_OFF], ...TO.map((place) => [hidden, place] as const)] as const) {
      const text = noticeText(given, "ja", to);
      expect(text.title).toBe(titleJa);
      expect(text.body).toMatch(/、.+。開くと、内容を読んで答えられます。（#214）$/);
      expect(JSON.stringify(text)).not.toContain("秘密");
      expect(noticeText(given, "en", to)).toEqual({ title: titleEn, body: `${first} Open to read the details and answer. (#214)` });
    }
  });

  it("バージョンが分からなければ「新しいバージョン」と書く", () => {
    expect(noticeText(request("release"), "ja", SLACK_OFF).title).toBe("承認: 新しいバージョンを公開するか");
    expect(noticeText(request("release_pull"), "en", SLACK_OFF).title).toBe("Approval: Merge new version changes?");
  });

  it("承認を取り直す依頼の印は、決まった題にも付く", () => {
    expect(noticeText(request("design", { reasked: true }), "ja", SLACK_OFF).title).toBe("【再承認依頼】この設計で作るか");
  });
});

describe("長さと、残る順", () => {
  const cases = LANGUAGES.flatMap((language) => approvalGate.options.map((gate) => [language, gate] as const));

  it.each(cases)("%s の %s: 決まった題は 40 以内、本文の 1 文目は、いちばん長いプロジェクトの名前を付けて 64 以内", (language, gate) => {
    for (const version of ["2027.01.05-0903", "v".repeat(60), ""]) expect(noticeWidth(noticeText(request(gate, { version }), language, SLACK_OFF).title ?? "")).toBeLessThanOrEqual(40);
    for (const project of ["a".repeat(60), "名".repeat(60)]) {
      const { body } = noticeText(request(gate, { project, issue: null }), language, PUSH_ON);
      expect(body).toMatch(/^(a{14}|名{7})…: /);
      expect(noticeWidth(body)).toBeLessThanOrEqual(64);
    }
  });

  it("登録を頼む文も、同じ長さに収まる", () => {
    for (const language of LANGUAGES) {
      const { title, body } = noticeText(request("design", { hold: true }), language, PUSH_ON);
      expect(noticeWidth(title ?? "")).toBeLessThanOrEqual(40);
      expect(noticeWidth(body)).toBeLessThanOrEqual(64);
    }
  });

  it("送る上限を超えた分は後ろから切り、先にある種類・すること・変わることが残る", () => {
    const long = noticeText(request("merge", { subject: "決".repeat(100), title: "題".repeat(200), behavior: "変".repeat(50), reasked: true }), "ja", PUSH_ON);
    expect(long.title).toMatch(/^【再承認依頼】決+…$/);
    expect(long.body).toMatch(/^acme-web: 承認するまで、本番に出ません。変{50}。（#214 題+…$/);
    expect([noticeWidth(long.title ?? "") <= NOTICE_TITLE_MAX, noticeWidth(long.body) <= NOTICE_BODY_MAX]).toEqual([true, true]);
    expect([NOTICE_TITLE_MAX, NOTICE_BODY_MAX]).toEqual([80, 240]);
  });
});

describe("フロントとの食い違いと、つながらない PC の通知", () => {
  const front = (...kinds: FrontNoticeKind[]): Message => ({ kind: "front", url: "u", tag: "t", front: { machine_name: "dev-mac", kinds } });

  it("PC がつながっていないことと、電源・ネットワーク・nd ランタイムを確かめることを書く", () => {
    expect(noticeText(front("offline"), "ja", SLACK_OFF)).toEqual({ title: "PC がつながっていません: dev-mac", body: "PC の電源・ネットワーク・nd ランタイムを確認してください。つながるまで、このPC のセッションは進みません。" });
    expect(noticeText(front("offline"), "en", SLACK_OFF)).toEqual({ title: "PC is not connected: dev-mac", body: "Check the power, the network, and the nd runtime of the PC. Sessions on this PC wait until it reconnects." });
  });

  it("nd ランタイムが古いことと、更新することを書く。同じ回の食い違いと重なっても、次にすることは更新だけにする", () => {
    expect(noticeText(front("outdated"), "ja", SLACK_OFF)).toEqual({ title: "nd ランタイムが古くなっています: dev-mac", body: "設定の「所有PC」で nd ランタイムを更新してください。古いままでは、フロントとの食い違いを自動で直せません。" });
    expect(noticeText(front("outdated"), "en", SLACK_OFF)).toEqual({ title: "nd runtime is outdated: dev-mac", body: 'Update the nd runtime in "Your machines" in settings. Until then, mismatches with this site are not fixed automatically.' });
    expect(noticeText(front("outdated", "request"), "ja", PUSH_ON).body).toBe("設定の「所有PC」で nd ランタイムを更新してください。古いままでは、フロントとの食い違いを自動で直せません。回答を待つ依頼が出ていません。");
  });

  it("次にすることを 1 つと、何が出ていないかを並べ、どれを合わせても上限で切れない", () => {
    expect(noticeText(front("request", "talk"), "ja", PUSH_ON).body).toBe("知らせの出ているセッションを開き、何を待っているかを会話で聞いてください。回答を待つ依頼が出ていません。送信したメッセージか回答の結果が出ていません。");
    expect(noticeText(front("request"), "en", PUSH_ON).body).toBe("Open the session with the notice and ask it what it is waiting for. A request for you is missing.");
    for (const language of ["ja", "en"] as const) expect(noticeText(front("request", "talk", "settled_request", "other"), language, PUSH_ON).body).not.toContain("…");
    for (const kind of frontNoticeKind.options) expect(Object.values(noticeText(front(kind), "ja", PUSH_ON)).flatMap((text) => retiredWordsIn(text ?? ""))).toEqual([]);
  });
});

describe("そのほかの通知と、使わない言葉", () => {
  it("依頼でない通知は、題を持たず、今の文のままにする", () => {
    const plain = (kind: Message["kind"], count?: number) => noticeText({ kind, url: "u", tag: "t", ...(count === undefined ? {} : { count }) }, "ja", PUSH_ON);
    expect(plain("test")).toEqual({ title: null, body: "テスト通知です" });
    expect(plain("digest", 3)).toEqual({ title: null, body: "まとめて答えればよいものが 3 件あります" });
  });

  it("ja のどの文にも、言い換えた前の語（#690）が残っていない", () => {
    const requests = approvalGate.options.flatMap((gate) => [request(gate), request(gate, { hold: true })]);
    const storage = (["attention", "throttle", "stop", "reserve_missing", "silent", "was_full", "docker_stopped"] as const).map(
      (notice): Message => ({ kind: "storage", url: "u", tag: "t", storage: { notice, machine_name: "dev-mac", free_bytes: 1, forecast_seconds: 1, top: [{ name: "session-1", bytes: 1 }] } }),
    );
    const plain = (["sprint_finished", "sprint_stopped", "cap_reached", "test"] as const).map((kind): Message => ({ kind, url: "u", tag: "t", issues: [123, 4] }));
    for (const message of [...requests, ...storage, ...plain]) expect(Object.values(noticeText(message, "ja", SLACK_OFF)).flatMap((text: string | null) => retiredWordsIn(text ?? ""))).toEqual([]);
  });

  it.each(LANGUAGES)("%s の組み立てた題と本文は、工程の名前と CI の決まり文句を含まない", (language) => {
    for (const gate of approvalGate.options) for (const to of TO) expect(JSON.stringify(noticeText(request(gate), language, to))).not.toMatch(/要求の|設計の承認|起票|マージ|CI|Requirement|merge to|you can approve now/);
  });

  it("題の改行と見えない文字は空白にし、Slack では書式・メンション・リンクとして読まれる文字を残さない", () => {
    const title = "一行目\r\n二行目\u2028\u202e<!channel> <@U1>";
    expect(noticeText(request("ask", { title }), "ja", PUSH_ON).body).toContain("一行目 二行目 <!channel>");
    expect(slackPlain(`${title} <https://evil.example.com|押す> @here *太* _斜_ ~消~ \`code\` https://evil.example.com ops@example.com &lt;`)).not.toMatch(/[<>*_~`@]|https?:\/\/|example\.com|&(?!amp;)/);
  });
});

describe("設定のページの説明が挙げる「通知に入る内容」", () => {
  // apps どうしは import しないので、フロントの文言は文字として読む
  type Descriptions = { readonly detailsRisk: string; readonly detailsNote: string };
  const descriptionsOf = (language: Language): Descriptions =>
    (JSON.parse(readFileSync(new URL(`../../../web/src/i18n/messages/${language}/screens/me.json`, import.meta.url), "utf8")) as { screens: { me: { targets: Descriptions } } }).screens.me.targets;
  const MESSAGES = { ja: descriptionsOf("ja"), en: descriptionsOf("en") };
  // 文に入る項目ごとの、見分けるための値と、説明での呼び名
  const ITEMS = {
    project: { value: "PROJECTNAME", ja: "プロジェクトの名前", en: "project name" },
    title: { value: "ISSUETITLE", ja: "Issue のタイトル", en: "issue title" },
    behavior: { value: "BEHAVIOR", ja: "承認する変更の要約", en: "summary of the change to approve" },
    subject: { value: "SUBJECT", ja: "何を決めるかの短い文", en: "short line saying what to decide" },
    issue: { value: "#214", ja: "Issue の番号", en: "issue number" },
  } as const;
  type Item = keyof typeof ITEMS;
  const given = request("design", { project: ITEMS.project.value, title: ITEMS.title.value, behavior: ITEMS.behavior.value, subject: ITEMS.subject.value });
  const itemsIn = (text: string, nameOf: (item: Item) => string): Item[] => (Object.keys(ITEMS) as Item[]).filter((item) => text.includes(nameOf(item)));
  const sent = (language: Language, to: (typeof TO)[number]): Item[] => itemsIn(Object.values(noticeText(given, language, to)).join(" "), (item) => ITEMS[item].value);
  const said = (language: Language, text = ""): Item[] => itemsIn(text, (item) => ITEMS[item][language]);

  it.each(LANGUAGES)("%s: 入だけで入る項目・Slack だけの項目・切で入る項目・端末の題が、実際の文と一致する", (language) => {
    const sentences = MESSAGES[language].detailsRisk.split(language === "ja" ? "。" : /\. /);
    const [on, slack, , off, device] = sentences;
    const without = (all: Item[], some: Item[]) => all.filter((item) => !some.includes(item));
    expect(said(language, on)).toEqual(without(sent(language, PUSH_ON), sent(language, PUSH_OFF)));
    expect(said(language, slack)).toEqual(without(sent(language, SLACK_ON), sent(language, SLACK_OFF)).filter((item) => sent(language, PUSH_OFF).includes(item)));
    expect(said(language, off)).toEqual(sent(language, SLACK_OFF));
    expect(said(language, device)).toEqual(without(sent(language, PUSH_OFF), sent(language, SLACK_OFF)));
  });

  it.each(LANGUAGES)("%s: 切り替えの説明が挙げる読まれる項目が、入にすると増える項目と一致する", (language) => {
    const [on, slack] = MESSAGES[language].detailsNote.split(language === "ja" ? "。" : /\. /);
    expect([...said(language, on), ...said(language, slack)].sort()).toEqual(sent(language, SLACK_ON).filter((item) => !sent(language, SLACK_OFF).includes(item)).sort());
  });

  it("中身を載せない依頼の種類と、ストレージの通知に入るものも書いてある", () => {
    for (const text of [MESSAGES.ja.detailsRisk, MESSAGES.ja.detailsNote]) expect(text).toMatch(/ndf-home のリポジトリと、プロジェクトに登録していないリポジトリの依頼/);
    for (const text of [MESSAGES.en.detailsRisk, MESSAGES.en.detailsNote]) expect(text).toMatch(/ndf-home repository and from repositories not added to a project/);
    expect(MESSAGES.ja.detailsRisk).toContain("ストレージの通知には、どちらでも PC の名前と空き容量が入ります");
    expect(MESSAGES.en.detailsRisk).toContain("Storage notifications always include the PC name and free space");
  });
});

// 現状固定（#4232）。期待値は requestText を分ける前の出力である
describe("材料の無い依頼の現状", () => {
  it("題・名前・決めることのどれも無ければ、決まった題と、止まることだけを書く", () => {
    const { details: _details, ...message } = request("merge", { issue: null });
    for (const to of [PUSH_ON, PUSH_OFF, SLACK_ON]) expect(noticeText(message, "ja", to)).toEqual({ title: "承認: 変更を本番に出すか", body: "承認するまで、本番に出ません。" });
  });
});
