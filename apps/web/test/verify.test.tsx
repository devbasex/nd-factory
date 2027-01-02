// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTranslator } from "../src/i18n/translate.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { Material } from "../src/screens/shared/approval-material.tsx";
import type { Decision } from "../src/screens/shared/decision.tsx";
import { MARKS_KEPT, readMarks, writeMarks } from "../src/screens/shared/verify-marks.ts";
import { type Verify, VerifyAnswers, VerifyMaterial } from "../src/screens/shared/verify-material.tsx";
import { DecisionOutline, outlineOf } from "../src/screens/shared/decision-outline.tsx";
import { AllowedDomainsContext } from "../src/ui/external-link.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";

// 検証依頼の材料・手順の印・答えの欄（#1007。docs/nd-factory/detail/decisions.md の「検証依頼」）。値はどれも作り物

afterEach(unmountAll);
beforeEach(() => window.localStorage.clear());

const VERIFY: Verify = {
  question_id: "fedcba9876543210fedcba9876543210",
  title: "本物の SSO の設定で、セッションから AWS にログインできること",
  target: { ref: "#123", title: "セッションのコンテナで AWS を使えるようにする", version: "nd ランタイム 0.14.0" },
  purpose: "済むと #123 を閉じられる",
  why_you: "あなたの AWS のアカウントでのログインが要る",
  cost: "約 5 分。動いているセッションには影響しない",
  preparation: "PC に AWS の SSO の設定があること",
  steps: [
    { open: "設定 → シークレット", do: "設定を貼り付けて保存する", expect: "一覧に 1 行増える" },
    { open: "新しいセッション", do: "1 のシークレットを選んで始める", expect: "会話が始まる" },
  ],
  rollback: "設定 → シークレットで、1 の行を削除する",
  asked_at: "2026-12-17T21:00:00.000Z",
};
const ID = "apr_01935b4e-7c2a-7d10-8f3e-00000000d092";

/** 送った値を覚える答えの口 */
function decisionOf(): Decision & { sent: unknown[] } {
  const sent: unknown[] = [];
  return { sent, submit: (values) => sent.push(values), locked: false, note: null, left: null, recheck: () => {}, startAnew: () => {}, sends: [], pending: null, withdraw: () => {} };
}

const APPROVAL = {
  approval_id: ID,
  gate: "verify",
  project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000b001",
  organizer_id: null,
  organizer_title: null,
  issues: ["acme/api#123"],
  title: VERIFY.title,
  estimate: VERIFY.cost,
  state: "waiting",
  waiting_since: "2026-12-17T21:00:00.000Z",
  version: 1,
  place: null,
  answerable: true,
  delivery: null,
  delivery_reason: null,
  delivery_text: null,
  can_answer: true,
  cannot_answer_reason: null,
  material_digest: "3f9a1c7e".repeat(8),
  material: { summary: null, design_review: null, diff: null, merge: null, verify: VERIFY, unknown_fields: [], truncated: [] },
  pull_request: null,
  pull_titles: [],
  issue_request: null,
  answer: null,
  relay: null,
  triage_reason: null,
} satisfies Approval;

describe("手順の印を端末に置く", () => {
  const store = () => {
    const values = new Map<string, string>();
    return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), values };
  };

  it("依頼ごとに印を置き、読み直せる。印を外しきった依頼は消す", () => {
    const s = store();
    writeMarks("apr_a", new Set([2, 1]), s);
    writeMarks("apr_b", new Set([1]), s);
    expect([...readMarks("apr_a", s)]).toEqual([1, 2]);
    writeMarks("apr_a", new Set(), s);
    expect(readMarks("apr_a", s).size).toBe(0);
    expect(JSON.parse(s.values.get("nd-verify-marks")!)).toEqual([["apr_b", [1]]]);
  });

  it(`覚えるのは新しく触った ${MARKS_KEPT} 件の依頼までで、古いものから捨てる`, () => {
    const s = store();
    for (let i = 0; i <= MARKS_KEPT; i++) writeMarks(`apr_${i}`, new Set([1]), s);
    expect(JSON.parse(s.values.get("nd-verify-marks")!)).toHaveLength(MARKS_KEPT);
    expect(readMarks(`apr_${MARKS_KEPT}`, s).has(1)).toBe(true);
  });

  it("壊れた値は無いものとして読み、保存できない端末でもページを開いている間は印を保つ", () => {
    const s = store();
    s.setItem("nd-verify-marks", "{壊れた");
    expect(readMarks("apr_x", s).size).toBe(0);
    writeMarks("apr_y", new Set([3]), null);
    expect([...readMarks("apr_y", null)]).toEqual([3]);
  });
});

describe("検証依頼の材料", () => {
  it("準備・手順・戻し方を、この順に出す。対象・目的・理由・時間と影響は先に出す 5 つの並びが持つので、取り次ぎの資料が無ければ繰り返さない（#1488）", () => {
    const { host } = render(<Material approval={APPROVAL} />);
    const names = [...host.querySelectorAll("[data-part='verify'] dt, [data-part='verify'] h3")].map((e) => e.textContent);
    expect(names).toEqual(["準備", "手順", "開く所", "すること", "こうなれば正しい", "開く所", "すること", "こうなれば正しい", "戻し方"]);
  });

  it("取り次ぎの資料があれば、元の資料の折り畳みの中に、対象・目的・理由・時間と影響も出す", () => {
    const { host } = render(<VerifyMaterial approvalId={ID} verify={VERIFY} relayed />);
    const names = [...host.querySelectorAll("[data-part='verify'] > dl.nd-detail:first-child dt")].map((e) => e.textContent);
    expect(names).toEqual(["対象", "目的", "理由", "時間と影響", "準備"]);
    expect(host.querySelector("[data-part='verify'] dd")?.textContent).toBe("#123 セッションのコンテナで AWS を使えるようにする（nd ランタイム 0.14.0）");
  });

  it("手順ごとに、開く所・すること・こうなれば正しいを見分けて出す", () => {
    const { host } = render(<VerifyMaterial approvalId={ID} verify={VERIFY} />);
    const step = (n: number, line: string) => host.querySelector(`[data-step="${n}"] [data-line="${line}"] dd`)?.textContent;
    expect([step(1, "open"), step(1, "do"), step(1, "expect")]).toEqual(["設定 → シークレット", "設定を貼り付けて保存する", "一覧に 1 行増える"]);
    expect([step(2, "open"), step(2, "do"), step(2, "expect")]).toEqual(["新しいセッション", "1 のシークレットを選んで始める", "会話が始まる"]);
  });

  it("手順に付けた印は、ほかのページへ移って描き直しても残る", () => {
    const first = render(<VerifyMaterial approvalId={ID} verify={VERIFY} />);
    click(first.host.querySelector("[data-step='1'] input[type='checkbox']"));
    expect(first.host.querySelector("[data-step='1']")?.getAttribute("data-done")).toBe("true");
    expect(first.host.querySelector("[data-part='verify-progress']")?.textContent).toBe("2 手順のうち 1 手順に印を付けました");
    unmountAll();
    const again = render(<VerifyMaterial approvalId={ID} verify={VERIFY} />);
    expect((again.host.querySelector("[data-step='1'] input") as HTMLInputElement).checked).toBe(true);
    expect((again.host.querySelector("[data-step='2'] input") as HTMLInputElement).checked).toBe(false);
  });
});

describe("検証依頼の材料の URL（#2601）", () => {
  const urlOf = (name: string) => `https://example.com/${name}`;
  const LINKED: Verify = {
    ...VERIFY,
    purpose: `済むと ${urlOf("purpose")} を閉じられる`,
    why_you: `${urlOf("why")}、あなたのログインが要る`,
    cost: `約 5 分（${urlOf("cost")}）`,
    preparation: `zip（${urlOf("a.zip")}）を保存する。`,
    steps: [{ open: urlOf("open"), do: `${urlOf("do")}。を開く`, expect: `${urlOf("expect")}が出る` }],
    rollback: `${urlOf("rollback")} で消す`,
  };
  const links = (host: HTMLElement) => [...host.querySelectorAll("button.nd-link-button")].map((e) => e.textContent);
  afterEach(() => vi.restoreAllMocks());

  it("準備・手順の 3 つの行・戻し方の URL を、直後の全角の文字を含めずにリンクにする", () => {
    const { host } = render(<VerifyMaterial approvalId={ID} verify={LINKED} />);
    expect(links(host)).toEqual(["a.zip", "open", "do", "expect", "rollback"].map(urlOf));
    expect(host.querySelector("[data-part='verify'] dd")?.textContent).toBe(LINKED.preparation);
  });

  it("先に出す目的・理由・時間と影響の URL も、取り次ぎの資料があるときの元の資料の欄の URL も、リンクにする", () => {
    const outline = render(<DecisionOutline approval={{ ...APPROVAL, material: { ...APPROVAL.material, verify: LINKED } }} />);
    expect(links(outline.host)).toEqual(["purpose", "why", "cost"].map(urlOf));
    const relayed = render(<VerifyMaterial approvalId={ID} verify={LINKED} relayed />);
    expect(links(relayed.host).slice(0, 4)).toEqual(["purpose", "why", "cost", "a.zip"].map(urlOf));
  });

  it("押すと行き先を確かめてから別のタブで開き、手順の印は変えない", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { host } = render(<VerifyMaterial approvalId="apr_url" verify={LINKED} />);
    click(buttonNamed(host, urlOf("open")));
    expect(open).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLElement>("dialog")!;
    expect(dialog.querySelector(".nd-url")?.textContent).toBe(urlOf("open"));
    click(buttonNamed(dialog, "開く"));
    expect(open).toHaveBeenCalledExactlyOnceWith(urlOf("open"), "_blank", "noopener,noreferrer");
    // 印はページを開いている間メモリーにも残るので、ほかのテストと違う依頼で見る
    expect((host.querySelector("[data-step='1'] input") as HTMLInputElement).checked).toBe(false);
  });

  it("許可されたドメインの URL は、確かめずに別のタブで開く", () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const { host } = render(
      <AllowedDomainsContext value={{ domains: ["example.com"], allow: null, reload: () => {} }}>
        <VerifyMaterial approvalId={ID} verify={LINKED} />
      </AllowedDomainsContext>,
    );
    click(buttonNamed(host, urlOf("a.zip")));
    expect(open).toHaveBeenCalledExactlyOnceWith(urlOf("a.zip"), "_blank", "noopener,noreferrer");
    expect(document.querySelector("dialog")).toBeNull();
  });
});

describe("検証依頼の答え", () => {
  it("期待どおりは 1 手で送る", () => {
    const decision = decisionOf();
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={VERIFY} decision={decision} />);
    click(buttonNamed(host, "期待どおり"));
    expect(decision.sent).toEqual([{ answer: "as_expected" }]);
  });

  it("期待と違うは、違った手順と起きたことが無いと送らず、そろえば手順の番号と一緒に送る", () => {
    const decision = decisionOf();
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={VERIFY} decision={decision} />);
    click(buttonNamed(host, "期待と違う"));
    click(buttonNamed(host, "期待と違うと回答する"));
    expect(decision.sent).toEqual([]);
    expect(host.textContent).toContain("違った手順を選んでください");
    expect(host.textContent).toContain("起きたことを入力してください");
    click(host.querySelector("input[type='radio'][value='2']"));
    typeInto(host.querySelector("textarea"), "会話が始まらない");
    click(buttonNamed(host, "期待と違うと回答する"));
    expect(decision.sent).toEqual([{ answer: "different", step: 2, reason: "会話が始まらない" }]);
  });

  it("できない・後では、理由が無いと送らない。「後で」と入力して送れる", () => {
    const decision = decisionOf();
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={VERIFY} decision={decision} />);
    click(buttonNamed(host, "できない・後で"));
    click(buttonNamed(host, "できないと回答する"));
    expect(decision.sent).toEqual([]);
    expect(host.textContent).toContain("できない理由を入力してください");
    click(buttonNamed(host, "「後で」と入力する"));
    click(buttonNamed(host, "できないと回答する"));
    expect(decision.sent).toEqual([{ answer: "cannot", reason: "後で" }]);
  });

  it.each(["期待と違う", "できない・後で"])("%s の文の欄に、秘密の値を書かないよう案内を出し、欄の説明として読ませる", (button) => {
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={VERIFY} decision={decisionOf()} />);
    click(buttonNamed(host, button));
    const field = host.querySelector("textarea")!;
    const hint = host.querySelector("[data-part='field-hint']")!;
    expect(hint.textContent).toBe("パスワード・トークン・鍵などの秘密の値は書かないでください。書いた文は Issue に残ります");
    expect(field.getAttribute("aria-describedby")?.split(" ")).toContain(hint.id);
  });
});

describe("受け入れテストの依頼の答え（#2717）", () => {
  const DONE_ASK: Verify = { ...VERIFY, acceptance_test_id: "acme-row-1", has_condition: false };
  const buttons = (verify: Verify) => [...render(<VerifyAnswers approval={APPROVAL} verify={verify} decision={decisionOf()} />).host.querySelectorAll(".nd-answer-bar button")].map((e) => e.textContent);

  it.each<[string, Partial<Verify>, string[]]>([
    ["受け入れテストで、着手の条件がある", { acceptance_test_id: "acme-row-1", has_condition: true }, ["期待どおり", "期待と違う", "できない・後で"]],
    ["受け入れテストで、着手の条件の有無が分からない", { acceptance_test_id: "acme-row-1" }, ["期待どおり", "期待と違う", "できない・後で"]],
    ["受け入れテストで、着手の条件が無い", DONE_ASK, ["済んだ", "期待と違う", "できない"]],
    ["行の ID の無い検証依頼で、着手の条件が無い", { has_condition: false }, ["期待どおり", "期待と違う", "できない・後で"]],
  ])("%s依頼のボタン", (_name, fields, expected) => {
    expect(buttons({ ...VERIFY, ...fields })).toEqual(expected);
  });

  it("済んだは 1 手で、期待どおりとして送る", () => {
    const decision = decisionOf();
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={DONE_ASK} decision={decision} />);
    click(buttonNamed(host, "済んだ"));
    expect(decision.sent).toEqual([{ answer: "as_expected" }]);
  });

  it("できないは、理由を書くまで送らない", () => {
    const decision = decisionOf();
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={DONE_ASK} decision={decision} />);
    click(buttonNamed(host, "できない"));
    click(buttonNamed(host, "できないと回答する"));
    expect(decision.sent).toEqual([]);
    typeInto(host.querySelector("textarea"), "ログインできない");
    click(buttonNamed(host, "できないと回答する"));
    expect(decision.sent).toEqual([{ answer: "cannot", reason: "ログインできない" }]);
  });

  it.each([true, false])("期待と違うは（着手の条件の有無: %s）、手順を選んでも、見えたことを書くまで送らない", (has_condition) => {
    const decision = decisionOf();
    const { host } = render(<VerifyAnswers approval={APPROVAL} verify={{ ...DONE_ASK, has_condition }} decision={decision} />);
    click(buttonNamed(host, "期待と違う"));
    click(host.querySelector("input[type='radio'][value='1']"));
    click(buttonNamed(host, "期待と違うと回答する"));
    expect(decision.sent).toEqual([]);
    typeInto(host.querySelector("textarea"), "一覧が開いた");
    click(buttonNamed(host, "期待と違うと回答する"));
    expect(decision.sent).toEqual([{ answer: "different", step: 1, reason: "一覧が開いた" }]);
  });

  it("先に出す選択肢も、ボタンと同じ 3 つにする", () => {
    const { options } = outlineOf({ ...APPROVAL, material: { ...APPROVAL.material, verify: DONE_ASK } }, createTranslator("ja"));
    expect(options.map(({ label }) => label)).toEqual(["済んだ", "期待と違う", "できない"]);
  });
});

describe("検証依頼を送らない前の版の値でも壊れない", () => {
  it("検証依頼の材料も目安（estimate）も無い前の版の資料を、検証依頼の欄なしで読める", () => {
    const { estimate: _estimate, ...row } = APPROVAL;
    const old = { ...row, gate: "ask", material: { ...APPROVAL.material, verify: undefined } } as unknown as Approval;
    const { host } = render(<Material approval={old} />);
    expect(host.querySelector("[data-part='verify']")).toBeNull();
    expect(host.querySelector("[data-material]")).not.toBeNull();
  });
});
