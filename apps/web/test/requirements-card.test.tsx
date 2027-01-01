import type { RequirementsDraft } from "@nd-factory/contracts/onboarding";
import { contentDigest } from "@nd-factory/core/development/content-digest";
import { onboardingFiles, onboardingIssueText, repositoryBoundDigest } from "@nd-factory/core/development/onboarding-content";
import { readRequirementsBody } from "@nd-factory/core/requirements-body";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GuideWording } from "../src/app/guide-wording.tsx";
import type { RouteClient } from "../src/app/operations.ts";
import { GuideModeContext } from "../src/app/settings-context.ts";
import { DevelopmentConfirmationContext } from "../src/screens/local/development-confirmation-card.tsx";
import { type RequirementsAnswers, RequirementsAnswersContext } from "../src/screens/local/requirements-card.tsx";
import { NO_SUBAGENTS, ToolCallCard } from "../src/screens/local/tool-view.tsx";
import { latestDraftOf } from "../src/transcript/requirements-draft.ts";
import { shownUnits } from "../src/transcript/shown.ts";
import type { AssistantBlock, AssistantUnit, DisplayUnit } from "../src/transcript/types.ts";
import { buttonNamed, click, render, typeInto, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 要件の案のカード（docs/nd-factory/onboarding.md の「要件の案を見せて決める」）

afterEach(unmountAll);

const DRAFT: RequirementsDraft = {
  card: "onboarding_requirements",
  headings: { what: "作るもの", usage: "遊び方", first: "最初に作る範囲", later: "後で足すもの" },
  body: { what: "ゲーム", usage: "遊ぶ", first: ["動く"], later: ["音"] },
  ai_decided: ["主役: 動物"],
  repository: null,
};
type Block = Extract<AssistantBlock, { type: "tool_use" }>;
const block = (over: Partial<RequirementsDraft["body"]> = {}, id = "toolu_1"): Block => ({
  type: "tool_use",
  id,
  name: "Bash",
  input: {},
  result: { isError: false, parts: [{ type: "text", text: JSON.stringify({ ...DRAFT, body: { ...DRAFT.body, ...over } }) }] },
  resultAgentId: null,
});
const unit = (one: Block): AssistantUnit => ({ kind: "assistant", key: one.id, at: null, lastAt: null, model: null, blocks: [one], source: { lines: [] } });
const human = (text: string): DisplayUnit => ({ kind: "human", key: text, at: null, text, images: [], source: { lines: [] } });

const answersOf = (over: Partial<RequirementsAnswers> = {}): RequirementsAnswers => ({
  latest: { id: "toolu_1", answered: false },
  sending: false,
  online: true,
  busy: false,
  send: vi.fn(),
  kept: { read: () => null, write: () => {} },
  ...over,
});
/** 「作り始める」の印を付ける API の代わり */
const marking = (answer: () => unknown = () => ({ ok: true, item: { confirmation_id: "dcf_01935b4e-7c2a-7d10-8f3e-00000000fd01" } })) => clientOf({ "development_confirmations.create": answer });
const draw = (one: Block, answers: RequirementsAnswers | null, { client } = marking()) =>
  render(
    <DevelopmentConfirmationContext value={{ client: client as unknown as RouteClient<"R17">, io, returnTo: "/" }}>
      <RequirementsAnswersContext value={answers}>
        <ToolCallCard block={one} images={{ load: () => Promise.reject(new Error("読まない")) }} subagents={NO_SUBAGENTS} />
      </RequirementsAnswersContext>
    </DevelopmentConfirmationContext>,
  ).host;
const begin = (host: ParentNode) => [...host.querySelectorAll("button")].find((b) => b.textContent === "作り始める");

describe("要件の案のカードの進め方（#1712）", () => {
  const guided = (mode: "beginner" | "standard", on = true) =>
    render(
      <GuideModeContext value={{ mode, show: () => {} }}>
        <GuideWording on={on}>
          <RequirementsAnswersContext value={answersOf()}>
            <ToolCallCard block={block()} images={{ load: () => Promise.reject(new Error("読まない")) }} subagents={NO_SUBAGENTS} />
          </RequirementsAnswersContext>
        </GuideWording>
      </GuideModeContext>,
    ).host;
  const decided = (host: ParentNode) => host.querySelector<HTMLDetailsElement>('[data-part="ai-decided"]')!;

  it("ビギナーモードでは、やさしい言葉で出し、AI が決めたことは畳んで件数を出す", () => {
    const host = guided("beginner");
    expect(host.querySelector("h3")?.textContent).toContain("こんなものを作ります");
    expect(host.querySelector('[data-term="repository"]')?.textContent).toBe("作品の保管場所（リポジトリ）");
    expect(decided(host).open).toBe(false);
    expect(decided(host).querySelector("summary")?.textContent).toContain("1");
  });

  it.each([
    ["通常モード", "standard", true],
    ["トグルが Off の人", "beginner", false],
  ] as const)("%sでは、今の言葉で出し、AI が決めたことを開いて出す", (_, mode, on) => {
    const host = guided(mode, on);
    expect(host.querySelector("h3")?.textContent).toBe("要件の案");
    expect(host.querySelector("[data-term]")).toBeNull();
    expect(decided(host).open).toBe(true);
  });
});

describe("要件の案のカード", () => {
  it("6 件以上なら減らすことを勧めるが、止めない", () => {
    const many = draw(block({ first: ["1", "2", "3", "4", "5", "6"] }), answersOf());
    expect(many.querySelector('[data-part="many"]')).not.toBeNull();
    expect(begin(many)?.disabled).toBe(false);
    expect(draw(block({ first: ["1", "2", "3", "4", "5"] }), answersOf()).querySelector('[data-part="many"]')).toBeNull();
  });

  it.each([
    ["最初に作る範囲が空", { first: [] }],
    ["最初に作る範囲が空白の行だけ", { first: [" "] }],
    ["作るものが空", { what: "" }],
    ["見出しと読まれる行がある", { usage: "遊ぶ\n## 別の見出し" }],
    ["会話で送れる長さを超える", { usage: "あ".repeat(4_000) }],
  ])("%sなら、理由を出して作り始められない", (_name, body) => {
    const host = draw(block(body), answersOf());
    expect(begin(host)?.disabled).toBe(true);
    expect(host.querySelectorAll('[data-part="problem"]')).toHaveLength(1);
  });

  it("行をもう一方へ移し、残した書きかけから、戻ったときも続けて直せる", async () => {
    const write = vi.fn();
    const host = draw(block(), answersOf({ kept: { read: () => null, write } }));
    click(host.querySelector('button[aria-label="最初の範囲にする: 音"]'));
    const moved = { ...DRAFT.body, first: ["動く", "音"], later: [] };
    expect(write).toHaveBeenLastCalledWith("requirements:toolu_1", moved);
    const send = vi.fn();
    const back = draw(block(), answersOf({ send, kept: { read: () => moved, write } }));
    click(begin(back) ?? null);
    await settle();
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^この要件で作り始めてください。[\s\S]*- 動く\n- 音\n/));
  });

  it("「もう少し話す」は、直した文に、直したいことを添えて送る", () => {
    const send = vi.fn();
    const host = draw(block(), answersOf({ send }));
    const labelled = (text: string) => [...host.querySelectorAll<HTMLTextAreaElement>("input, textarea")].find((e) => e.labels?.[0]?.textContent?.includes(text));
    typeInto(labelled("作るもの"), "星を集めるゲーム");
    click(buttonNamed(host, "もう少し話す"));
    typeInto(labelled("直したいこと"), "敵も出したい");
    click(buttonNamed(host, "送信"));
    expect(send).toHaveBeenCalledWith(expect.stringMatching(/^要件の案を直してください。\n敵も出したい\n\n## 作るもの\n\n星を集めるゲーム\n/));
  });

  it("「もう少し話す」の送信は、直したいことが空か、見出しと読まれる行があれば使えず、もう一度押すと閉じる", () => {
    const talked = (body: Partial<RequirementsDraft["body"]>, over: Partial<RequirementsAnswers> = {}) => {
      const host = draw(block(body), answersOf(over));
      click(buttonNamed(host, "もう少し話す"));
      return { host, field: () => host.querySelector<HTMLTextAreaElement>('[data-part="talk"] textarea') };
    };
    const open = talked({ what: "" });
    expect(buttonNamed(open.host, "送信")?.disabled).toBe(true);
    typeInto(open.field(), "敵も出したい");
    // 作り始められない案でも、話すことはできる
    expect(begin(open.host)?.disabled).toBe(true);
    expect(buttonNamed(open.host, "送信")?.disabled).toBe(false);
    typeInto(open.field(), "あ".repeat(4_000));
    expect(open.host.querySelectorAll('[data-part="problem"]')).toHaveLength(2);
    expect(buttonNamed(open.host, "送信")?.disabled).toBe(true);
    click(buttonNamed(open.host, "もう少し話す"));
    expect(open.field()).toBeNull();
    expect(open.host.querySelectorAll('[data-part="problem"]')).toHaveLength(1);

    for (const { host, field } of [talked({ usage: "遊ぶ\n## 別の見出し" }), talked({}, { busy: true })]) {
      typeInto(field(), "敵も出したい");
      expect(buttonNamed(host, "送信")?.disabled).toBe(true);
      expect(begin(host)?.disabled).toBe(true);
    }
  });

  const printed = (text: string, isError = false): Block => ({ ...block(), result: { isError, parts: [{ type: "text", text }] } });
  const LINE = JSON.stringify(DRAFT);

  it.each([
    ["結果の最後の行にある", `state: reviewing\n${LINE}\n`],
    ["後ろに別の出力の行が続く", `${LINE}\nrc=0\nstate: reviewing\n回答を待つ質問 0 件\n`],
    ["後ろに別の JSON の行が続く", `${LINE}\n{"ok":true}\n{途中で切れた\n`],
    ["前に古い案がある", `${JSON.stringify({ ...DRAFT, body: { ...DRAFT.body, what: "古い案" } })}\n${LINE}\nrc=0\n`],
  ])("要件の案の JSON が%sとき、カードを 1 件出し、作るものを直せる", (_name, text) => {
    const host = draw(printed(text), answersOf());
    expect(host.querySelectorAll(".nd-requirements-card")).toHaveLength(1);
    const what = host.querySelector("textarea");
    expect(what?.value).toBe("ゲーム");
    typeInto(what, "星を集めるゲーム");
    expect(what?.value).toBe("星を集めるゲーム");
    expect(what?.matches(":disabled")).toBe(false);
  });

  it.each([
    ["失敗した結果", printed(`${LINE}\nrc=1`, true)],
    ["要件の案の JSON が無い結果", printed('{"ok":true}\nrc=0')],
    ["形が要件の案と合わない結果", printed(`${JSON.stringify({ ...DRAFT, body: null })}\nrc=0`)],
  ])("%sでは、カードを出さない", (_name, one) => {
    expect(draw(one, answersOf()).querySelector(".nd-requirements-card")).toBeNull();
  });

  it("AI が決めたことは、あるときだけ並べる", () => {
    expect(draw(block(), answersOf()).querySelector('[data-part="ai-decided"] li')?.textContent).toBe("主役: 動物");
    const none: Block = { ...block(), result: { isError: false, parts: [{ type: "text", text: JSON.stringify({ ...DRAFT, ai_decided: [] }) }] } };
    expect(draw(none, answersOf()).querySelector('[data-part="ai-decided"]')).toBeNull();
  });

  it("前の案・送っている案・送った案では、作り始めるボタンを使えない", () => {
    expect(begin(draw(block(), answersOf({ latest: { id: "toolu_2", answered: false } })))).toBeUndefined();
    expect(begin(draw(block(), answersOf({ latest: { id: "toolu_1", answered: true } })))).toBeUndefined();
    expect(begin(draw(block(), answersOf({ sending: true })))?.closest("[hidden]")).not.toBeNull();
  });

  it("送れない会話では、読むだけにする", () => {
    const host = draw(block(), null);
    expect(begin(host)).toBeUndefined();
    expect(host.querySelector("fieldset")?.disabled).toBe(true);
    expect(buttonNamed(host, "もう少し話す")).toBeUndefined();
  });
});

describe("「作り始める」の印", () => {
  const [PROJECT, TEAM] = ["prj_01935b4e-7c2a-7d10-8f3e-00000000a101", "team_01935b4e-7c2a-7d10-8f3e-00000000a001"] as const;
  const project = { project_id: PROJECT, team_id: TEAM } as NonNullable<NonNullable<RequirementsDraft["destination"]>["project"]>;
  const withDestination = (destination: RequirementsDraft["destination"]): Block => ({ ...block(), result: { isError: false, parts: [{ type: "text", text: JSON.stringify({ ...DRAFT, repository: destination === null ? null : "acme/my-game", destination }) }] } });
  /** コマンドが、会話に届いた文から読む中身 */
  const filesOf = (text: string) => onboardingFiles(onboardingIssueText(readRequirementsBody(text), DRAFT.headings));

  it("1 回押すと、直した後の見えている要件に印が付いてから、会話へ 1 回だけ送る。カードもダイアログも増えない", async () => {
    const send = vi.fn();
    const api = marking(() => (expect(send).not.toHaveBeenCalled(), { ok: true, item: {} }));
    const host = draw(withDestination({ repository_id: 2001, visibility: "private", project }), answersOf({ send }), api);
    typeInto([...host.querySelectorAll<HTMLTextAreaElement>("textarea")][0], "星を集めるゲーム  \n\n ねこが主役 ");
    click(begin(host) ?? null);
    await settle();
    expect(send).toHaveBeenCalledTimes(1);
    const text = String(send.mock.calls[0]?.[0]);
    expect(text).toContain("星を集めるゲーム");
    expect(api.calls.map(({ item }) => item)).toEqual([
      { digest: contentDigest(filesOf(text)), repository_id: 2001, project_id: PROJECT, seen: { visibility: "private", team_id: TEAM }, idempotency_key: expect.any(String) },
    ]);
    expect(document.querySelectorAll('dialog, [role="dialog"], .nd-handoff-card')).toHaveLength(0);
    expect(document.querySelectorAll(".nd-requirements-card")).toHaveLength(1);
  });

  it.each([
    ["「あとで作る」なら、中身だけ", null, (text: string) => contentDigest(filesOf(text))],
    ["プロジェクトがまだ無ければ、見たリポジトリと公開の範囲も", { repository_id: 2001, visibility: "private" as const, project: null }, (text: string) => repositoryBoundDigest(filesOf(text), { id: 2001, visibility: "private" })],
  ])("%sを縛り、渡す先が空の印を付ける", async (_name, destination, digestOf) => {
    const send = vi.fn();
    const api = marking();
    click(begin(draw(withDestination(destination), answersOf({ send }), api)) ?? null);
    await settle();
    expect(api.calls.map(({ item }) => item)).toEqual([{ digest: digestOf(String(send.mock.calls[0]?.[0])), repository_id: null, project_id: null, idempotency_key: expect.any(String) }]);
  });

  it.each([
    ["断られた", () => ({ ok: false, status: 409, reason: "state_mismatch" }), "公開の範囲かチームが変わりました"],
    ["応答が無い", () => Promise.reject(new TypeError("fetch failed")), "もう一度押してください"],
  ])("印を付けられなければ（%s）、会話へ送らずに理由を出し、もう一度押せる", async (_name, answer, said) => {
    const send = vi.fn();
    const host = draw(block(), answersOf({ send }), marking(answer));
    click(begin(host) ?? null);
    await settle();
    expect(send).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(said);
    expect(begin(host)?.disabled).toBe(false);
  });

  it("公開のリポジトリのときだけ、だれでも読めることを出す", () => {
    expect(draw(withDestination({ repository_id: 2001, visibility: "public", project }), answersOf()).querySelector('[data-part="public"]')?.textContent).toContain("だれでも読めます");
    expect(draw(withDestination({ repository_id: 2001, visibility: "private", project }), answersOf()).querySelector('[data-part="public"]')).toBeNull();
  });
});

describe("要件の案の読み方", () => {
  it("ツールの実行の 1 行にまとめず、カードで出す", () => {
    expect(shownUnits([unit(block())], false).map((u) => u.kind)).toEqual(["assistant"]);
  });

  it("最後の案だけを直せるものとし、その後にカードから送った文があれば答えたものとする", () => {
    const [old, last] = [unit(block({}, "toolu_1")), unit(block({}, "toolu_2"))];
    expect(latestDraftOf([old, human("送る文 1"), last], ["送る文"])).toEqual({ id: "toolu_2", answered: false });
    expect(latestDraftOf([old, last, human("ほかの話")], ["送る文"])).toEqual({ id: "toolu_2", answered: false });
    expect(latestDraftOf([last, human("送る文 2")], ["送る文"])).toEqual({ id: "toolu_2", answered: true });
    expect(latestDraftOf([human("送る文")], ["送る文"])).toBeNull();
  });
});
