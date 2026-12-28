import { writeRow } from "@nd-factory/contracts/row-codec";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { describe, expect, it } from "vitest";
import { delegation, human, INC, MEMBER, mission, OWNER, refusal, world } from "./world.ts";

// understandings.list・understandings.advance・understandings.revert（docs/nd-factory/beginner-mode.md の「理解をどう見るか」）。
// 振り分けと本物のハンドラーを、偽の表の上で動かす

const ME = human(OWNER);
const ISSUE = "acme/web#12";
const T1 = "2026-12-01T00:00:00.000Z";
const T2 = "2026-12-02T00:00:00.000Z";
const VIEWPOINTS = ["completeness", "exceptions", "non_functional", "resources", "security"];

function setup({ on = true }: { on?: boolean } = {}) {
  const lines: string[] = [];
  const w = world({ logSink: (line) => lines.push(line) });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "guide.beginner_mode", on, updated_at: T1 }));
  const at = (iso: string) => {
    w.now.ms = Date.parse(iso);
  };
  at(T1);
  const list = (who = ME) => w.read(who, "understandings.list", {});
  const stageOf = async (viewpoint: string, who = ME) => (await list(who)).items.find((item) => item["viewpoint"] === viewpoint);
  const advance = (item: object, who = ME) => w.read(who, "understandings.advance", { viewpoint: "security", ...item });
  const revert = (item: object, who = ME) => w.read(who, "understandings.revert", { viewpoint: "security", ...item });
  const rows = () => w.table.rows("users").filter((row) => String(row["sk"]).startsWith("UNDERSTANDING#"));
  return { w, lines, at, list, stageOf, advance, revert, rows };
}

describe("理解の記録", () => {
  it("記録が無ければ、5 つの観点を「まだ話していない」で返す", async () => {
    const { list } = setup();
    expect(await list()).toEqual({ ok: true, items: VIEWPOINTS.map((viewpoint) => ({ viewpoint, stage: "not_discussed", changed_at: null, issue: null })), next_cursor: null });
  });

  it("書いた段・時刻・きっかけの Issue を、その観点だけに返す", async () => {
    const { advance, list } = setup();
    const written = { viewpoint: "security", stage: "discussed", changed_at: T1, issue: ISSUE };
    expect(await advance({ stage: "discussed", issue: ISSUE })).toEqual({ ok: true, item: written });
    const { items } = await list();
    expect(items.filter((item) => item["stage"] !== "not_discussed")).toEqual([written]);
  });

  it("段が変わるたびに 1 行を足して前の行を残し、今の段は最新の行から引く。戻した後も、また進められる", async () => {
    const { at, advance, revert, rows, stageOf } = setup();
    await advance({ stage: "explained", issue: ISSUE });
    const [first] = rows();
    at(T2);
    expect(await revert({ stage: "not_discussed" })).toEqual({ ok: true, item: { viewpoint: "security", stage: "not_discussed", changed_at: T2, issue: null } });
    expect(await stageOf("security")).toMatchObject({ stage: "not_discussed", changed_at: T2 });
    expect(rows()).toHaveLength(2);
    expect(rows()).toContainEqual(first);
    at("2026-12-03T00:00:00.000Z");
    await advance({ stage: "discussed" });
    expect(await stageOf("security")).toMatchObject({ stage: "discussed" });
  });

  it("行には、観点・段・時刻・きっかけの Issue のほかを残さない", async () => {
    const { advance, rows } = setup();
    await advance({ stage: "discussed", issue: ISSUE });
    expect(rows()).toEqual([{ pk: `USER#${OWNER}`, sk: `UNDERSTANDING#security#${T1}`, schema_version: 1, incarnation: expect.any(String), user_id: OWNER, viewpoint: "security", stage: "discussed", at: T1, issue: ISSUE }]);
  });

  it("進める操作は段を下げず、戻す操作は段を上げない。どちらも行を足さずに今の段を返す", async () => {
    const { at, advance, revert, rows } = setup();
    await advance({ stage: "explained" });
    at(T2);
    for (const stage of ["discussed", "explained"]) expect(await advance({ stage }), stage).toMatchObject({ ok: true, item: { stage: "explained", changed_at: T1 } });
    await revert({ stage: "not_discussed" });
    expect(await revert({ stage: "discussed" })).toMatchObject({ ok: true, item: { stage: "not_discussed" } });
    expect(rows()).toHaveLength(2);
  });

  it("時計が最新の行より遅れていても、後から書いた段が今の段になる", async () => {
    const { at, advance, revert, stageOf } = setup();
    at(T2);
    await advance({ stage: "discussed" });
    at(T1);
    await revert({ stage: "not_discussed" });
    expect(await stageOf("security")).toMatchObject({ stage: "not_discussed" });
  });

  it.each([
    ["会話の文", { stage: "discussed", text: "答えの文" }],
    ["進める先にならない段", { stage: "not_discussed" }],
    ["知らない観点", { stage: "discussed", viewpoint: "speed" }],
    ["ほかの人の ID", { stage: "discussed", user_id: MEMBER }],
  ])("%s を渡すと、書かずに 400 で断る", async (_name, item) => {
    const { advance, rows } = setup();
    expect(await advance(item)).toMatchObject({ ok: false, status: 400 });
    expect(rows()).toEqual([]);
  });

  it("同じチームの人にも見えず、互いの段を変えない", async () => {
    const { advance, revert, stageOf } = setup();
    await advance({ stage: "discussed" });
    expect(await stageOf("security", human(MEMBER))).toMatchObject({ stage: "not_discussed" });
    await advance({ stage: "explained" }, human(MEMBER));
    await revert({ stage: "not_discussed" }, human(MEMBER));
    expect(await stageOf("security")).toMatchObject({ stage: "discussed" });
  });

  it("本人が任せた AI は本人の段を書けて、きっかけの Issue は委任には返さない", async () => {
    const { advance, stageOf } = setup();
    expect(await advance({ stage: "discussed", issue: ISSUE }, delegation(OWNER))).toMatchObject({ ok: true, item: { stage: "discussed", issue: null } });
    expect(await stageOf("security", delegation(OWNER))).toMatchObject({ stage: "discussed", issue: null });
    for (const who of [ME, mission(OWNER)]) expect(await stageOf("security", who)).toMatchObject({ stage: "discussed", issue: ISSUE });
  });

  it("トグルが Off の人には、どの操作も 404 feature_disabled で断り、何も書かない", async () => {
    const { advance, list, revert, rows } = setup({ on: false });
    expect([await list(), await advance({ stage: "discussed" }), await revert({ stage: "not_discussed" })]).toEqual(Array.from({ length: 3 }, () => refusal(404, "feature_disabled")));
    expect(rows()).toEqual([]);
  });

  it("操作の記録とログに、観点・段・きっかけの Issue を残さない", async () => {
    const { advance, lines, w } = setup();
    await advance({ stage: "discussed", issue: ISSUE });
    const audit = w.table.rows("audit");
    expect(audit.some((row) => row["operation"] === "understandings.advance")).toBe(true);
    expect(JSON.stringify([audit, lines])).not.toMatch(/security|discussed|acme\/web/);
  });
});
