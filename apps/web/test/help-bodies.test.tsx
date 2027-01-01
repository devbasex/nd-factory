import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createI18n } from "../src/i18n/context.ts";
import { HelpScreen } from "../src/screens/help/help.tsx";
import type * as Search from "../src/screens/help/search.ts";
import { buttonNamed, click, NOW, render, typeInto, unmountAll, until } from "./support/render.tsx";

// ヘルプの本文を文書ごとに読む途中と、読めなかったとき（docs/nd-factory/help.md の「文書の出し方」）

const network = vi.hoisted(() => ({ down: false }));

// 検索で見る形を、どの回のタスクでそろえたか。同じ回に 2 本をそろえると、その間は入力も表示も止まる
const made = vi.hoisted(() => ({ turn: 0, turns: [] as number[] }));

vi.mock("../src/screens/help/search.ts", async (original) => {
  const search = await original<typeof Search>();
  const helpParts: typeof search.helpParts = (texts) => {
    made.turns.push(made.turn);
    setTimeout(() => (made.turn += 1));
    return search.helpParts(texts);
  };
  return { ...search, helpParts };
});

vi.mock("virtual:nd-help", async () => {
  const { helpTexts } = await import("../src/screens/help/texts.ts");
  const body = (text: string) => () => (network.down ? Promise.reject(new Error("offline")) : Promise.resolve({ default: text, texts: helpTexts(text) }));
  const rows = ["a", "b", "c"].map((id) => ({ id, path: `docs/${id}.md` }));
  return {
    catalog: { version: 1, include: [], documents: rows.map(({ id, path }) => ({ title: `文書 ${id}`, summary: "説明", section: "使い方", path, covers: ["src/**"] })) },
    page: {
      version: 1,
      source: { repository: "acme/ndf", commit: "0123456789abcdef0123456789abcdef01234567", tag: "ndf--v1.2.3" },
      sections: [{ section: "使い方", id: "use", en: "Use" }],
      documents: rows.map((row) => ({ ...row, audience: "user", en: { title: row.id, summary: row.id } })),
      external: [],
      excluded: [],
    },
    bodies: { a: body("# a\n\nりんごの本文\n"), b: body("# b\n\nみかんの本文\n"), c: body("# c\n\nぶどうの本文\n") },
    images: {},
  };
});

// 読み終えた本文は部品が覚えるので、テストごとに別の文書を見る。つながらないまま開くと、先に読むのは 1 本目で止まる
beforeEach(() => {
  network.down = true;
});
afterEach(unmountAll);

const open = (documentId?: string) => render(<HelpScreen documentId={documentId} exit={null} />, createI18n("ja", "UTC", () => NOW), "/help").host;
const retry = (host: HTMLElement) => click(buttonNamed(host, "もう一度"));

it("文書の本文を読めなければ、題を残して読めないことを出し、もう一度押すと読める", async () => {
  const host = open("a");
  await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
  expect([host.querySelector("h1")?.textContent, host.querySelector("article")]).toEqual(["文書 a", null]);

  network.down = false;
  retry(host);
  await until(() => expect(host.querySelector("article")?.textContent).toContain("りんごの本文"));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("本文がそろわない間は「当たる文書がありません」と出さず、そろえば 1 本ずつ用意してから、開いていない文書の本文にも当たる", async () => {
  const host = open();
  typeInto(host.querySelector("input"), "みかん");
  expect(host.querySelector('[role="status"]')?.getAttribute("data-state")).toBe("loading");
  await until(() => expect(host.querySelector('[role="alert"]')).not.toBeNull());
  expect(host.textContent).not.toContain("当たる文書がありません");

  network.down = false;
  retry(host);
  await until(() => expect([...host.querySelectorAll<HTMLElement>("[data-help]")].map((row) => row.dataset["help"])).toEqual(["b"]));
  expect(made.turns).toHaveLength(3);
  expect(new Set(made.turns).size).toBe(3);
});
