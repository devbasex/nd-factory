import type { GuideMode } from "@nd-factory/contracts/values";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GuideWording } from "../src/app/guide-wording.tsx";
import type { RouteClient } from "../src/app/operations.ts";
import { GuideModeContext } from "../src/app/settings-context.ts";
import { LearnContext, LearnStages, useLearnTalk } from "../src/screens/local/learn-talk.ts";
import { type SubagentSource, ToolCallCard } from "../src/screens/local/tool-view.tsx";
import { learnCallsOf, learnQuestionOf } from "../src/transcript/learn.ts";
import { shownUnits } from "../src/transcript/shown.ts";
import type { AssistantBlock, AssistantUnit, ToolResult } from "../src/transcript/types.ts";
import { RefRepoContext } from "../src/ui/github-ref.tsx";
import { clientOf, ioOf, list, type Row } from "./support/me-screen.tsx";
import { buttonNamed, click, render, unmountAll, until } from "./support/render.tsx";

// 学ぶ問いのカード（docs/nd-factory/beginner-mode.md の「学ぶ問いのカード」、#3279）

beforeEach(() => {
  window.sessionStorage.clear();
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

const STOPS = { label: "止まる", changes: "ページが白いままになる", reason: "失敗したときの動きを書いていないため" };
const KEEPS = { label: "前の天気が出る", changes: "古い天気が残る", reason: "前の結果を取っておくため" };
const QUESTION = {
  version: 1,
  id: "0123456789abcdef0123456789abcdef",
  source: "ndf-ask:learn",
  issue: 12,
  aspect: "exceptions",
  phase: "pr",
  question: "天気の通信がつながらないと、ページはどうなる？",
  options: [STOPS, KEEPS],
  repo: "/work/web",
  session: "s1",
  asked_at: "2026-12-28T00:00:00Z",
  state: "waiting",
  answer: null,
  retracted: null,
  delivered_at: null,
  reply: null,
};
const openedOf = (over: Row = {}, metrics: Row = { ask_version: 1, receiver: "screen" }) => ({ tool: "ask", status: "ok", metrics, items: [{ ...QUESTION, ...over }] });
const resultOf = (json: unknown, isError = false): ToolResult => ({ isError, parts: [{ type: "text", text: `質問を残しました\n${JSON.stringify(json)}` }] });
const bash = (id: string, result: ToolResult | null): Extract<AssistantBlock, { type: "tool_use" }> => ({ type: "tool_use", id, name: "Bash", input: { command: "ndf ask open --file q.json" }, result }) as Extract<AssistantBlock, { type: "tool_use" }>;
const unitOf = (...blocks: AssistantBlock[]): AssistantUnit => ({ kind: "assistant", key: "a1", at: null, lastAt: null, model: null, blocks, source: { lines: [0] } });

describe("学ぶ問いの読み方", () => {
  it("ndf ask open の結果から、観点を理解の記録の名前にして読む", () => {
    expect(learnQuestionOf(resultOf(openedOf({ aspect: "missing_features" })))).toMatchObject({ aspect: "completeness", about: { issue: 12 }, question: QUESTION.question });
  });

  it.each<[string, ToolResult | null]>([
    ["ほかの区分の質問", resultOf(openedOf({ source: "ndf-ask:cost" }))],
    ["一覧で読み返した結果", resultOf(openedOf({}, { ask_version: 1 }))],
    ["知らない観点", resultOf(openedOf({ aspect: "cost" }))],
    ["理由の無い選択肢", resultOf(openedOf({ options: [STOPS, { ...KEEPS, reason: " " }] }))],
    ["断られた結果", resultOf({ tool: "ask", status: "stopped", metrics: {}, items: [] })],
    ["失敗した実行", resultOf(openedOf(), true)],
    ["まだ結果の無い実行", null],
  ])("%s はカードにしない", (_, result) => {
    expect(learnQuestionOf(result)).toBeNull();
  });

  it("後ろに別の出力が続いても読み、2 つあれば後ろのほうを読む", () => {
    const text = [openedOf({ issue: 11 }), openedOf(), { ok: true }].map((json) => JSON.stringify(json)).join("\n");
    expect(learnQuestionOf({ isError: false, parts: [{ type: "text", text: `${text}\nexit=0\n` }] })?.about?.issue).toBe(12);
  });

  it("要件の案の所でオンボーディングが出す問いは、機能の抜け漏れの問いとして読み、出し直したら最後の 1 つだけにする（#1712）", () => {
    const learn = { card: "onboarding_learn", question: "音を最初の版に入れると、どうなる？", options: [STOPS, KEEPS] };
    expect(learnQuestionOf(resultOf(learn))).toEqual({ aspect: "completeness", question: learn.question, options: learn.options, about: null });
    expect(learnCallsOf([unitOf(bash("t1", resultOf(learn)), bash("t2", resultOf(learn)), bash("t3", resultOf(openedOf())))])).toEqual(["t2", "t3"]);
  });

  it("同じ Issue の同じ段に出し直した問いは最後の 1 つだけにし、ほかの段と Issue の問いは残す", () => {
    const units = [unitOf(bash("t1", resultOf(openedOf()))), unitOf(bash("t2", resultOf(openedOf({ phase: "design" }))), bash("t3", resultOf(openedOf({ aspect: "security" }))), bash("t4", resultOf(openedOf({ issue: 13 }))))];
    expect([...learnCallsOf(units)].toSorted()).toEqual(["t2", "t3", "t4"]);
  });
});

/** 理解の記録を持つ、作り物のサーバー */
function serverOf(explained: readonly string[] = []) {
  const stages = new Map(["completeness", "exceptions", "non_functional", "resources", "security"].map((viewpoint) => [viewpoint, explained.includes(viewpoint) ? "explained" : "not_discussed"]));
  const state = { refuses: false };
  const { client, calls } = clientOf((name, item) => {
    if (name === "understandings.list") return list([...stages].map(([viewpoint, stage]) => ({ viewpoint, stage, changed_at: null, issue: null })));
    if (state.refuses) return { ok: false, status: 404, reason: "feature_disabled" };
    if (stages.get(String(item["viewpoint"])) !== "explained") stages.set(String(item["viewpoint"]), String(item["stage"]));
    return { ok: true, item: { viewpoint: item["viewpoint"], stage: stages.get(String(item["viewpoint"])), changed_at: null, issue: null } };
  });
  return { client: client as unknown as RouteClient<"R17">, calls, state, advanced: () => calls.filter(({ name }) => name === "understandings.advance").map(({ item }) => item) };
}
type Server = ReturnType<typeof serverOf>;

const NO_SUBAGENTS = { find: () => null } as unknown as SubagentSource;
const IMAGES = { load: () => Promise.reject(new Error("読まない")) };
const OPENED = { machine_id: "mch_1", container_id: "dev-0", session_id: "s1" };
const UNITS = [unitOf(bash("toolu_learn", resultOf(openedOf())))];

const ONLINE = ioOf({ device: null });
const OFFLINE = ioOf({ device: null, online: false });

function Talk({ client, online, units }: { client: RouteClient<"R17">; online: boolean; units: AssistantUnit[] }) {
  const io = online ? ONLINE : OFFLINE;
  const { learn, setExplained } = useLearnTalk({ client, io, returnTo: "/", online, units, self: "usr_example-a", opened: OPENED });
  return (
    <LearnContext value={learn}>
      {learn !== null && learn.cards.size > 0 ? <LearnStages learn={learn} onRead={setExplained} /> : null}
      {shownUnits(units, false, false, learn?.cards).map((unit) =>
        unit.kind === "assistant" ? unit.blocks.map((block) => (block.type === "tool_use" ? <ToolCallCard key={block.id} block={block} images={IMAGES} subagents={NO_SUBAGENTS} /> : null)) : <p key={unit.key} data-unit={unit.kind} />,
      )}
    </LearnContext>
  );
}

const draw = (server: Server, { on = true, mode = "beginner", online = true, units = UNITS }: { on?: boolean; mode?: GuideMode; online?: boolean; units?: AssistantUnit[] } = {}) =>
  render(
    <GuideModeContext value={{ mode, show: () => {} }}>
      <GuideWording on={on}>
        <RefRepoContext value={{ repo: "acme/web", redmine: null }}>
          <Talk client={server.client} online={online} units={units} />
        </RefRepoContext>
      </GuideWording>
    </GuideModeContext>,
  ).host;
const card = (host: HTMLElement) => host.querySelector<HTMLElement>(".nd-learn-card");
const settled = (server: Server) => until(() => expect(server.calls.filter(({ name }) => name === "understandings.list").length).toBeGreaterThan(0));

describe("学ぶ問いのカード", () => {
  it.each<[string, boolean, GuideMode]>([
    ["トグルが Off の人", false, "beginner"],
    ["通常モードの人", true, "standard"],
  ])("%s には出さず、ほかのツールの実行と同じ 1 行に畳み、理解の記録も読まない", (_, on, mode) => {
    const server = serverOf();
    const host = draw(server, { on, mode });
    expect(card(host)).toBeNull();
    expect(host.querySelector('[data-unit="tool_group"]')).not.toBeNull();
    expect(server.calls).toEqual([]);
  });

  it("気づき・理由・問いの順に出し、答えなくても進むと伝え、答えるまで何も記録しない", async () => {
    const server = serverOf();
    const host = draw(server);
    await settled(server);
    expect([...card(host)!.querySelectorAll("[data-part]")].map((part) => part.getAttribute("data-part"))).toEqual(["notice", "why", "question", "options"]);
    expect(card(host)!.textContent).toContain(QUESTION.question);
    expect(card(host)!.textContent).toContain("回答しなくても、開発は進みます");
    expect(server.advanced()).toEqual([]);
  });

  it("答えると「一緒に考えた」、理由まで選べると「自分で説明できた」をきっかけの Issue と記録し、答えた直後は開いたまま理由を見せる", async () => {
    const server = serverOf();
    const host = draw(server);
    click(buttonNamed(host, STOPS.label));
    await until(() => expect(server.advanced()).toEqual([{ viewpoint: "exceptions", stage: "discussed", issue: "acme/web#12" }]));
    expect(card(host)!.textContent).toContain(STOPS.changes);
    await until(() => expect(card(host)!.textContent).toContain("「一緒に考えた」と記録しました"));
    click(buttonNamed(host, STOPS.reason));
    await until(() => expect(server.advanced()[1]).toEqual({ viewpoint: "exceptions", stage: "explained", issue: "acme/web#12" }));
    await until(() => expect(card(host)!.textContent).toContain("「自分で説明できた」と記録しました"));
    expect(card(host)!.querySelector('[data-part="outcomes"]')!.textContent).toContain(STOPS.reason);
  });

  it("要件の案の問いは、まだ Issue が無いので、きっかけの Issue を付けずに機能の抜け漏れの段を記録する（#1712）", async () => {
    const server = serverOf();
    const host = draw(server, { units: [unitOf(bash("toolu_learn", resultOf({ card: "onboarding_learn", question: "音を後にすると？", options: [STOPS, KEEPS] })))] });
    click(buttonNamed(host, STOPS.label));
    await until(() => expect(server.advanced()).toEqual([{ viewpoint: "completeness", stage: "discussed" }]));
  });

  it("予想が外れても「不正解」と出さず、起きることと理由を見せ、段は「一緒に考えた」のままにする", async () => {
    const server = serverOf();
    const host = draw(server);
    click(buttonNamed(host, STOPS.label));
    await until(() => expect(card(host)!.textContent).toContain("「一緒に考えた」と記録しました"));
    click(buttonNamed(host, KEEPS.reason));
    await until(() => expect(server.advanced()).toHaveLength(2));
    expect(server.advanced().map((item) => item["stage"])).toEqual(["discussed", "discussed"]);
    const shown = card(host)!.textContent;
    for (const text of ["それぞれで実際に起きることと、その理由です", STOPS.changes, STOPS.reason, KEEPS.changes, KEEPS.reason]) expect(shown).toContain(text);
    expect(shown).not.toMatch(/不正解|間違|正しくは/);
  });

  it("「説明してほしい」を読むと「一緒に考えた」を記録し、理由を読んだ後には理由を選ばせない", async () => {
    const server = serverOf();
    const host = draw(server);
    click(buttonNamed(host, "説明してほしい"));
    await until(() => expect(server.advanced()).toMatchObject([{ stage: "discussed" }]));
    expect(card(host)!.textContent).toContain(KEEPS.reason);
    expect([STOPS.label, STOPS.reason].map((name) => buttonNamed(host, name))).toEqual([undefined, undefined]);
  });

  it("「あとで」を押すと何も記録せずに 1 行に畳み、開き直したページでも畳んだままで、押すと開く", async () => {
    const server = serverOf();
    click(buttonNamed(draw(server), "あとで"));
    const host = draw(server);
    expect(card(host)).toBeNull();
    expect(host.querySelector('[data-folded="later"]')!.textContent).toContain("例外の扱い: あとで見る");
    expect(server.advanced()).toEqual([]);
    click(buttonNamed(host, "開く"));
    expect(card(host)).not.toBeNull();
  });

  it("「自分で説明できた」観点は 1 行になり、押すと今までの形で開く", async () => {
    const server = serverOf(["exceptions"]);
    const host = draw(server);
    await until(() => expect(host.querySelector('[data-folded="explained"]')?.textContent).toContain("例外の扱い: 自分で説明できた"));
    expect(card(host)).toBeNull();
    click(buttonNamed(host, "開く"));
    expect(card(host)!.querySelector('[data-part="options"]')).not.toBeNull();
  });

  it("記録できなければ理由を出し、「もう一度」で同じ段を送り直せる", async () => {
    const server = serverOf();
    server.state.refuses = true;
    const host = draw(server);
    click(buttonNamed(host, "説明してほしい"));
    await until(() => expect(buttonNamed(host, "もう一度")).toBeDefined());
    server.state.refuses = false;
    click(buttonNamed(host, "もう一度"));
    await until(() => expect(card(host)!.textContent).toContain("「一緒に考えた」と記録しました"));
  });

  it("つながっていない間は答えられないが、「あとで」は押せる", () => {
    const host = draw(serverOf(), { online: false });
    expect([STOPS.label, KEEPS.label, "説明してほしい", "あとで"].map((name) => buttonNamed(host, name)?.disabled)).toEqual([true, true, true, false]);
  });
});
