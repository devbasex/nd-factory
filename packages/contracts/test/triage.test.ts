import { describe, expect, it } from "vitest";
import { type ApprovalGate, type AskMaterial, isHeld, organizerMayAnswer, type RelayMaterial, relayFits, relayTargetOf, relayUnmatched, TRIAGE_WINDOW_MS, triageReasonOf, type VerifyMaterial } from "../src/rows/decisions.ts";
import { RESTART_ASK_SOURCE } from "../src/ndf-run.ts";
import { INPUT_ANSWER_MAX } from "../src/rows/local.ts";
import { isNoReplyNotice, TRIAGE_REPEATED_NOTE, triageAskText, triageAskTriager, triageReportText } from "../src/triage.ts";

// オーガナイザーが先に捌く（docs/nd-factory/detail/decisions.md の「オーガナイザーが先に捌く」「バトラーに替える」、#1385・#1445）

const T0 = Date.parse("2026-12-19T10:00:00.000Z");
const WINDOW = TRIAGE_WINDOW_MS.organizer;
const until = new Date(T0 + WINDOW).toISOString();
const ask = (reversible: string | null) => ({ ask: { reversible } as AskMaterial });

describe("オーガナイザーが答えてよいか", () => {
  it.each<[ApprovalGate]>([["requirement"], ["design"], ["merge"], ["release"], ["release_pull"], ["other"]])("要求の承認・過去の設計の承認・リリースの承認・何を問うか分からない承認は答えられない: %s", (gate) => {
    expect(organizerMayAnswer(gate, null)).toBe(false);
  });

  it("戻し方の無い `ndf ask` の質問（取り返しのつかない操作）は答えられず、戻し方のある質問と検証依頼は答えられる", () => {
    expect(organizerMayAnswer("ask", ask(null))).toBe(false);
    expect(organizerMayAnswer("ask", null)).toBe(false);
    expect(organizerMayAnswer("ask", ask("設定を 1 行戻す"))).toBe(true);
    expect(organizerMayAnswer("verify", null)).toBe(true);
  });

  it("セッションの再起動を聞く質問は、戻し方があっても答えられない（#3869）", () => {
    expect(organizerMayAnswer("ask", { ask: { reversible: "後から再起動できる", source: RESTART_ASK_SOURCE } as AskMaterial })).toBe(false);
  });

  it("受け入れテストの行の ID の付いた検証依頼は答えられず、無いものは答えられる", () => {
    expect(organizerMayAnswer("verify", { verify: { acceptance_test_id: "acme-row-1" } as VerifyMaterial })).toBe(false);
    expect(organizerMayAnswer("verify", { verify: { has_condition: false } as VerifyMaterial })).toBe(true);
  });
});

describe("オーガナイザー待ちと期限", () => {
  const MINUTE = 60_000;
  const at = (minutes: number): string => new Date(T0 + minutes * MINUTE).toISOString();

  it("PC の接続が切れていた間は期限を進めず、つながった後に残りの時間から数える（#3606）", () => {
    const row = { triage: "butler" as const, triage_until: at(10) };
    // 4 分たってから 19 分切れた。残りは 6 分
    const lost = [{ from: at(4), to: at(23) }];
    expect(isHeld(row, T0 + 15 * MINUTE, [{ from: at(4), to: null }])).toBe(true);
    expect(triageReasonOf(row, T0 + 15 * MINUTE, [{ from: at(4), to: null }])).toBeNull();
    expect(isHeld(row, T0 + 29 * MINUTE - 1, lost)).toBe(true);
    expect(isHeld(row, T0 + 29 * MINUTE, lost)).toBe(false);
    expect(triageReasonOf(row, T0 + 29 * MINUTE, lost)).toBe("timed_out");
  });

  it("切れていた時間の合計が 1 時間に達したら disconnected で人へ出し、つながっても捌く者へ戻さない（#3606）", () => {
    const row = { triage: "organizer" as const, triage_until: at(20) };
    const lost = [{ from: at(1), to: at(31) }, { from: at(35), to: null }];
    expect(isHeld(row, T0 + 65 * MINUTE - 1, lost)).toBe(true);
    expect(triageReasonOf(row, T0 + 65 * MINUTE, lost)).toBe("disconnected");
    expect(triageReasonOf(row, T0 + 66 * MINUTE, [lost[0]!, { from: at(35), to: at(65) }])).toBe("disconnected");
  });

  it("期限を過ぎて人へ出したものは、その後に接続が切れても捌く者へ戻さず、理由も変えない（#3606）", () => {
    const row = { triage: "butler" as const, triage_until: at(10) };
    expect(triageReasonOf(row, T0 + 200 * MINUTE, [{ from: at(11), to: null }])).toBe("timed_out");
  });

  it("期限の前だけオーガナイザー待ちで、過ぎたら timed_out として人へ出る", () => {
    const row = { triage: "organizer" as const, triage_until: until };
    expect(isHeld(row, T0, [])).toBe(true);
    expect(triageReasonOf(row, T0, [])).toBeNull();
    expect(isHeld(row, T0 + WINDOW, [])).toBe(false);
    expect(triageReasonOf(row, T0 + WINDOW, [])).toBe("timed_out");
  });

  it("バトラー待ちの期限は 10 分、オーガナイザー待ちは 20 分で、バトラー待ちも期限の前だけ人に出ない", () => {
    expect(TRIAGE_WINDOW_MS).toEqual({ butler: 10 * 60_000, organizer: 20 * 60_000 });
    const row = { triage: "butler" as const, triage_until: new Date(T0 + TRIAGE_WINDOW_MS.butler).toISOString() };
    expect(isHeld(row, T0 + TRIAGE_WINDOW_MS.butler - 1, [])).toBe(true);
    expect(triageReasonOf(row, T0, [])).toBeNull();
    expect(isHeld(row, T0 + TRIAGE_WINDOW_MS.butler, [])).toBe(false);
    expect(triageReasonOf(row, T0 + TRIAGE_WINDOW_MS.butler, [])).toBe("timed_out");
  });

  it("人へ出した行と、欄の無い前の行は待たない", () => {
    const escalated = { triage: "human", triage_reason: "escalated" } as const;
    expect(isHeld(escalated, T0, [])).toBe(false);
    expect(triageReasonOf(escalated, T0, [])).toBe("escalated");
    expect(isHeld({}, T0, [])).toBe(false);
    expect(triageReasonOf({}, T0, [])).toBeNull();
  });
});

describe("取り次ぎの資料が区分の答えに当たるか", () => {
  const relay = (words: (RelayMaterial["options"][number]["word"] | undefined)[], recommended = "A"): Pick<RelayMaterial, "options" | "recommendation"> => ({
    options: words.map((word, i) => ({ label: String.fromCharCode(65 + i), description: "説明", ...(word === undefined ? {} : { word }) })),
    recommendation: { option: recommended, reason: "理由" },
  });

  it("質問の選択肢は語を持たず、承認は承認する・直すに、検証依頼は期待どおり・できないに当てる", () => {
    expect(relayFits("ask", relay([undefined, undefined]))).toBe(true);
    expect(relayFits("ask", relay(["approved", undefined]))).toBe(false);
    expect(relayFits("requirement", relay(["approved", "request_changes"]))).toBe(true);
    expect(relayFits("requirement", relay(["approved", undefined]))).toBe(false);
    expect(relayFits("release", relay(["approved", "as_expected"]))).toBe(false);
    expect(relayFits("verify", relay(["as_expected", "cannot"]))).toBe(true);
  });

  it("推す選択肢は選択肢のどれかで、名前は重ならない", () => {
    expect(relayFits("ask", relay([undefined, undefined], "Z"))).toBe(false);
    expect(relayFits("ask", { options: [{ label: "A", description: "x" }, { label: "A", description: "y" }], recommendation: { option: "A", reason: "r" } })).toBe(false);
  });

  // #1489: 質問の取り次ぎの選択肢は、元の質問の選択肢のどれに当たるかを持つ
  const asked = ["承認する", "変更要求", "作らない"];
  const mapped = (targets: (string | undefined)[]): Pick<RelayMaterial, "options" | "recommendation"> => ({
    options: [
      { label: "承認する", description: "説明", ...(targets[0] === undefined ? {} : { option: targets[0] }) },
      { label: "直してから", description: "説明", ...(targets[1] === undefined ? {} : { option: targets[1] }) },
    ],
    recommendation: { option: "承認する", reason: "理由" },
  });

  it("質問の選択肢は、当たる先か名前が元の質問の選択肢のどれかでなければ当たらない", () => {
    expect(relayFits("ask", mapped([undefined, "変更要求"]), asked)).toBe(true);
    expect(relayFits("ask", mapped(["承認する", "変更要求"]), asked)).toBe(true);
    expect(relayFits("ask", mapped([undefined, undefined]), asked)).toBe(false);
    expect(relayFits("ask", mapped([undefined, "あとで"]), asked)).toBe(false);
    expect(relayUnmatched(mapped([undefined, "あとで"]).options, asked)).toEqual(["直してから"]);
    expect(relayUnmatched(mapped([undefined, "変更要求"]).options, asked)).toEqual([]);
  });

  it("当たる先の無い選択肢は名前そのものに当たり、承認と検証依頼の選択肢は当たる先を持たない", () => {
    expect(relayTargetOf({ label: "承認する" })).toBe("承認する");
    expect(relayTargetOf({ label: "直してから", option: "変更要求" })).toBe("変更要求");
    expect(relayFits("requirement", { options: [{ label: "A", description: "x", word: "approved", option: "承認する" }, { label: "B", description: "y", word: "request_changes" }], recommendation: { option: "A", reason: "r" } })).toBe(false);
  });
});

describe("オーガナイザーの会話へ頼む文", () => {
  const base = { issuer: "worker" as const, gate: "ask" as const, title: "有料の検証環境を足すか", repository: "acme/web", issue: "acme/web#12", digest: "a".repeat(64), triager: "organizer" as const, until, answerable: true, withdrawable: true };

  it("出した者・内容・期限と、決まったコマンドの 3 つを書く", () => {
    const text = triageAskText(base);
    expect(text).toContain("ワーカー（ndf run）");
    expect(text).toContain("有料の検証環境を足すか（acme/web#12・区分 ask）");
    expect(text).toContain(until);
    expect(text).toContain(`nd-approvals answer ${"a".repeat(64)} --word`);
    expect(text).toContain(`nd-approvals escalate ${"a".repeat(64)} --file`);
    expect(text).toContain(`nd-approvals withdraw ${"a".repeat(64)} --reason`);
  });

  it("答えられない依頼には答えるコマンドを書かず、取り下げられない依頼には取り下げるコマンドを書かない", () => {
    const text = triageAskText({ ...base, issuer: "referee", gate: "requirement", answerable: false, withdrawable: false });
    expect(text).toContain("レフェリー（ndf supervisor）");
    expect(text).not.toContain("nd-approvals answer");
    expect(text).not.toContain("nd-approvals withdraw");
    expect(text).toContain("nd-approvals escalate");
  });

  it("人へ出す資料の書き方の決まり（利用者に起きること・内側の言葉の言い換え・初めて出る語の説明・重ねない）を短く載せ、会話への文 1 つに収まる（#1488）", () => {
    const text = triageAskText({ ...base, repeated: true });
    for (const rule of ["利用者に何が起きるか", "仕組みの内側の言葉", "初めて出る語は短く説明する", "同じことを 2 度書かない", "decide", "points"]) expect(text).toContain(rule);
    for (const rule of ["premise に前提", "problem に課題", "to_decide に決めたいこと", "元の依頼にあった承認の対象と資料を残す", "承認の対象は target に", "そのファイルを持つ PR を evidence で指す", "evidence に書かなくてよい"]) expect(text).toContain(rule);
    expect(text.length).toBeLessThanOrEqual(INPUT_ANSWER_MAX);
  });

  it("前の答えを送り直した後にまた来た依頼にだけ、経緯を添える", () => {
    expect(triageAskText({ ...base, repeated: true })).toContain(TRIAGE_REPEATED_NOTE);
    expect(triageAskText(base)).not.toContain(TRIAGE_REPEATED_NOTE);
  });

  it("頼む文から頼む先を見分け、頼む文でなければ null を返す", () => {
    expect(triageAskTriager(triageAskText(base))).toBe("organizer");
    expect(triageAskTriager(triageAskText({ ...base, triager: "butler" }))).toBe("butler");
    expect(triageAskTriager(triageAskText({ ...base, issuer: "organizer", triager: "butler", answerable: false }))).toBe("butler");
    expect(triageAskTriager("バトラーの権限で済むものは捌いてください")).toBeNull();
  });
});

describe("バトラーが捌いた結果をオーガナイザーへ知らせる文", () => {
  const report = { outcome: "answered" as const, title: "有料の検証環境を足すか", repository: "acme/web", issue: "acme/web#12", reason: "待ちは 1 日" };

  it("返しごとに 1 行（Issue・返し・題・理由の要約）を 1 つの文に書き、知らせるものが無ければ文を作らない", () => {
    const text = triageReportText([report, { ...report, outcome: "timed_out", issue: null, title: "要求の承認", reason: null }]);
    expect(text?.split("\n")).toEqual([
      "バトラーが、人への問いを次のとおり捌きました（知らせだけで、返事は要りません）。",
      "- acme/web#12・自分で回答した・有料の検証環境を足すか・待ちは 1 日",
      "- acme/web・期限までに捌かず人へ出た・要求の承認",
    ]);
    expect(triageReportText([])).toBeNull();
  });

  it("返事の要らない知らせと見分けられる。対処を頼む文・2 行目より後に同じ語がある文・人の文・別のセッションから届いた文は当てない", () => {
    const text = triageReportText([report]) ?? "";
    const asked = (answer: string) => isNoReplyNotice({ origin: "ask_conversation", answers: [answer] });
    expect([text, "キューの失敗に対処してください", `次の知らせを読んでください\n${text}`].map(asked)).toEqual([true, false, false]);
    expect([undefined, "session_message" as const].map((origin) => isNoReplyNotice({ origin, answers: [text] }))).toEqual([false, false]);
  });

  it("長い理由は切り、会話への文 1 つの長さに収まらない行は件数だけを書く", () => {
    const text = triageReportText(Array.from({ length: 40 }, () => ({ ...report, reason: "理".repeat(1_000) }))) ?? "";
    expect([...text].length).toBeLessThanOrEqual(INPUT_ANSWER_MAX);
    expect(text).toMatch(/- ほか \d+ 件$/);
    expect(text.split("\n")[1]).toContain(`${"理".repeat(149)}…`);
  });

  describe("まだ渡っていない前の知らせとまとめる（#3601）", () => {
    const rowsOf = (text: string | null) => (text ?? "").split("\n").slice(1);
    const many = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ ...report, issue: `acme/web#${from + i}`, reason: "理".repeat(150) }));
    /** 書いた行と、件数だけにした分の合計 */
    const totalOf = (text: string | null) => rowsOf(text).reduce((sum, row) => sum + Number(/^- ほか (\d+) 件$/.exec(row)?.[1] ?? 1), 0);

    it("前の知らせの行を先に並べ、依頼ごとの結果を 1 件も落とさない", () => {
      const first = triageReportText([report]);
      const second = triageReportText([{ ...report, title: "2 件目" }]);
      const merged = triageReportText([{ ...report, title: "3 件目" }], [first!, second!]);
      expect(rowsOf(merged)).toEqual([...rowsOf(first), ...rowsOf(second), "- acme/web#12・自分で回答した・3 件目・待ちは 1 日"]);
      expect(isNoReplyNotice({ origin: "ask_conversation", answers: [merged!] })).toBe(true);
    });

    it("収まらない分は件数だけを書き、続けてまとめても件数を失わない", () => {
      let text = triageReportText(many(1, 10));
      for (const from of [11, 21, 31, 41]) text = triageReportText(many(from, 10), [text!]);
      expect([...text!].length).toBeLessThanOrEqual(INPUT_ANSWER_MAX);
      expect(totalOf(text)).toBe(50);
      expect(rowsOf(text).filter((row) => row.startsWith("- ほか"))).toHaveLength(1);
      // 件数だけになった後も、収まる行は書く
      const short = triageReportText([{ ...report, title: "短", reason: null }], [`見出し\n- acme/web・取り下げた・前\n- ほか 3 件`]);
      expect(rowsOf(short)).toEqual(["- acme/web・取り下げた・前", "- acme/web#12・自分で回答した・短", "- ほか 3 件"]);
    });
  });
});
