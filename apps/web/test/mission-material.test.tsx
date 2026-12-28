import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissMaterial, MATERIAL_KEY, MATERIAL_OFF_KEY, materialCandidates, type MaterialMemory, type MaterialSource, NO_MEMORY, pickMaterial } from "../src/screens/mission/material.ts";
import { MaterialLine, type MaterialLineProps } from "../src/screens/mission/material-line.tsx";
import type { QueueProgress } from "../src/screens/mission/summary.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// ミッションのセッションの開始のページの考える材料（docs/nd-factory/mission-work.md の「考える材料」）。値はすべて作り物

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-03-20T03:00:00.000Z");
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const TODAY = "2026-03-20";
const TOMORROW = "2026-03-21";

type Theme = MaterialSource["themes"][number];
const theme = (n: number, over: Partial<Theme> = {}): Theme => ({
  theme_id: `thm_example-${n}`,
  name: `作り物のテーマ ${n}`,
  status: "active",
  next: "作り物の問い",
  updated_at: ago(20 + n),
  problem: null,
  ...over,
});

const PROJECT = "prj_example-1";
const CONTAINER = { machine_id: "mch_example", session_id: "ses_example", project_id: PROJECT, repository: "acme/app" };
const queue = (over: Partial<QueueProgress> = {}): QueueProgress => ({ key: "mch_example/ses_example", steady: 1, movable: 1, open: 2, movedAt: ago(8), ...over });
const source = (over: Partial<MaterialSource> = {}): MaterialSource => ({ queues: [], containers: [CONTAINER], projects: [{ project_id: PROJECT, name: "acme-app" }], themes: [], now: NOW, ...over });

describe("選ぶ規則", () => {
  it("プロジェクトは、開いた Issue があって 7 日動いていないときだけ対象にする", () => {
    expect(materialCandidates(source({ queues: [queue()] })).map((m) => m.key)).toEqual([`project_idle:${PROJECT}`]);
    expect(materialCandidates(source({ queues: [queue({ movedAt: ago(6) })] }))).toEqual([]);
    expect(materialCandidates(source({ queues: [queue({ open: 0 })] }))).toEqual([]);
    // 動いた時刻が分からなければ、動いていないとは言わない
    expect(materialCandidates(source({ queues: [queue({ movedAt: null })] }))).toEqual([]);
    // 同じプロジェクトのほかのキューが最近動いていれば、動いている
    const other = { ...CONTAINER, session_id: "ses_example-2" };
    expect(materialCandidates(source({ containers: [CONTAINER, other], queues: [queue(), queue({ key: "mch_example/ses_example-2", open: 0, movedAt: ago(1) })] }))).toEqual([]);
  });

  it("active のテーマは、次に考えることがあって 14 日変わっていないときだけ対象にする", () => {
    expect(materialCandidates(source({ themes: [theme(1)] })).map((m) => m.reason)).toEqual(["theme_idle"]);
    expect(materialCandidates(source({ themes: [theme(1, { updated_at: ago(13) })] }))).toEqual([]);
    expect(materialCandidates(source({ themes: [theme(1, { next: null })] }))).toEqual([]);
  });

  it("paused と done のテーマは対象にならない", () => {
    expect(materialCandidates(source({ themes: [theme(1, { status: "paused" }), theme(2, { status: "done" })] }))).toEqual([]);
  });

  it("プロジェクトの理由をテーマより先に、同じ理由の中では長く動いていないものから並べる", () => {
    const keys = materialCandidates(source({ queues: [queue()], themes: [theme(1), theme(5)] })).map((m) => m.key);
    expect(keys).toEqual([`project_idle:${PROJECT}`, "theme_idle:thm_example-5", "theme_idle:thm_example-1"]);
  });
});

describe("1 日に 1 つまで", () => {
  const candidates = materialCandidates(source({ themes: [theme(1), theme(2)] }));

  it("同じ日は、最初に出したものだけを出す。無ければ出さず、その日の分も使わない", () => {
    const first = pickMaterial(candidates, NO_MEMORY, TODAY);
    expect(first.material?.key).toBe("theme_idle:thm_example-2");
    expect(pickMaterial(candidates, first.memory, TODAY).material?.key).toBe("theme_idle:thm_example-2");
    const none = pickMaterial([], NO_MEMORY, TODAY);
    expect(none).toEqual({ material: null, memory: NO_MEMORY });
  });

  it("消した日は、ほかの候補があっても出さず、次の日に次の候補を出す", () => {
    const first = pickMaterial(candidates, NO_MEMORY, TODAY);
    const dismissed = dismissMaterial(first.memory, first.material!);
    expect(pickMaterial(candidates, dismissed, TODAY).material).toBeNull();
    expect(pickMaterial(candidates, dismissed, TOMORROW).material?.key).toBe("theme_idle:thm_example-1");
  });
});

describe("今は出さない", () => {
  it("同じ対象の同じ理由は、状態が変わるまで出ない", () => {
    const [target] = materialCandidates(source({ themes: [theme(1)] }));
    const memory: MaterialMemory = dismissMaterial(NO_MEMORY, target!);
    expect(pickMaterial(materialCandidates(source({ themes: [theme(1)] })), memory, TOMORROW).material).toBeNull();
    // テーマが動き（最後のコミットの時刻が変わり）、なお 14 日を超えていれば、また出る
    const moved = materialCandidates(source({ themes: [theme(1, { updated_at: ago(15) })] }));
    expect(pickMaterial(moved, memory, TOMORROW).material?.key).toBe("theme_idle:thm_example-1");
  });
});

describe("開始のページの 1 行", () => {
  const feed: MaterialLineProps["feed"] = { queues: [], containers: [], teams: [], projects: [], rows: [] };
  const fetchSpy = vi.fn();

  beforeEach(() => {
    window.localStorage.clear();
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => {
    unmountAll();
    vi.unstubAllGlobals();
    fetchSpy.mockReset();
  });

  it("1 行を出し、「今は出さない」で消える。API を呼ばず、端末には ID と時刻だけを書く", () => {
    const { host } = render(<MaterialLine feed={feed} themes={[theme(1)]} workProjectId="prj_example-work" now={NOW} />);
    const line = host.querySelector("[data-part=material]");
    expect(line?.textContent).toContain("作り物のテーマ 1");
    expect(line?.querySelector("a")?.getAttribute("href")).toContain("thm_example-1");
    click(buttonNamed(host, "今は出さない"));
    expect(host.querySelector("[data-part=material]")).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = window.localStorage.getItem(MATERIAL_KEY) ?? "";
    expect(stored).toContain("thm_example-1");
    expect(stored).not.toContain("作り物のテーマ");
    expect(stored).not.toContain("作り物の問い");
  });

  it("候補が無ければ行ごと出ない", () => {
    const { host } = render(<MaterialLine feed={feed} themes={[theme(1, { updated_at: ago(1) })]} workProjectId="prj_example-work" now={NOW} />);
    expect(host.querySelector("[data-part=material]")).toBeNull();
    expect(window.localStorage.getItem(MATERIAL_KEY)).toBeNull();
  });

  it("設定で止めていれば出さない", () => {
    window.localStorage.setItem(MATERIAL_OFF_KEY, "true");
    const { host } = render(<MaterialLine feed={feed} themes={[theme(1)]} workProjectId="prj_example-work" now={NOW} />);
    expect(host.querySelector("[data-part=material]")).toBeNull();
  });

  it("キューが読めていない間は選ばない（プロジェクトの理由が先のため）", () => {
    const { host } = render(<MaterialLine feed={{ ...feed, queues: null }} themes={[theme(1)]} workProjectId="prj_example-work" now={NOW} />);
    expect(host.querySelector("[data-part=material]")).toBeNull();
  });
});

describe("出す場所", () => {
  const ROOT = join(__dirname, "..", "..", "..");
  const filesUnder = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? filesUnder(path) : /\.tsx?$/.test(name) ? [path] : [];
    });

  it("ミッションのセッションの開始のページだけが描き、通知・Slack（API）とほかのページからは使わない", () => {
    const users = [...filesUnder(join(ROOT, "apps", "web", "src")), ...filesUnder(join(ROOT, "apps", "api", "src"))]
      .filter((path) => {
        const text = readFileSync(path, "utf8");
        // 同じ置き場からの読み込み（./material.ts）は、mission の置き場の中だけで見る。API の判断の部品にも同じ名前のファイルがある
        return /mission\/material(-line)?\.(ts|tsx)["']/.test(text) || (path.includes(join("screens", "mission")) && /["']\.\/material(-line)?\.(ts|tsx)["']/.test(text));
      })
      .map((path) => relative(ROOT, path).replaceAll("\\", "/"))
      .sort();
    // my-work.tsx は、設定の「ndf-home」で全部を止める切り替えの鍵だけを使う
    expect(users).toEqual(["apps/web/src/screens/mission/material-line.tsx", "apps/web/src/screens/mission/mission-start.tsx", "apps/web/src/screens/work/my-work.tsx"]);
    expect(readFileSync(join(ROOT, "apps", "web", "src", "screens", "work", "my-work.tsx"), "utf8")).not.toContain("material-line");
  });
});
