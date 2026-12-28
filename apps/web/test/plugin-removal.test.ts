import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { changesTo } from "../src/screens/plugin-removal.ts";

type Plugin = ListRow<"plugins.list">;

const ids = (from: number, count: number) => Array.from({ length: count }, (_, k) => `prj_01935b4e-7c2a-7d10-8f3e-${String(from + k).padStart(12, "0")}`) as Plugin["project_ids"];
const row = (over: Partial<Plugin>) => ({ enabled: true, future_projects: true, project_ids: ids(0, 2), ...over }) as Plugin;

describe("削除を元に戻した後にそろえる変更", () => {
  it("同じなら送らない", () => expect(changesTo(row({}), row({}))).toEqual([]));

  it("有効・無効と、使うプロジェクトの違いだけを送る", () => {
    const [a, b, c] = ids(0, 3);
    expect(changesTo(row({ enabled: false, future_projects: false, project_ids: [a!, c!] }), row({ project_ids: [a!, b!] }))).toEqual([{ enabled: false, future_projects: false, add_project_ids: [c], remove_project_ids: [b] }]);
  });

  it("1 回で送れる 100 件を超えたら分け、無効にするのは初めの 1 回で送る", () => {
    const changes = changesTo(row({ enabled: false, project_ids: [] }), row({ project_ids: ids(0, 150) }));
    expect(changes.map((change) => [change.enabled, change.remove_project_ids?.length])).toEqual([[false, 100], [undefined, 50]]);
  });
});
