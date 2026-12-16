import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { createTranslator } from "../src/i18n/translate.ts";
import type { SessionFeed } from "../src/screens/local/session-feed.ts";
import { defaultPlace, groupsOf, matchesQuery, placesOf, rowsOfReading, valueOfScope, valueText } from "../src/screens/ndf-settings-view.ts";

// ndf設定（R23）の見る場所と行の組み立て（#752）

type Reading = ListRow<"ndf_settings.list">;

const t = createTranslator("ja");
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000c001";

describe("見る場所", () => {
  const feed = {
    machines: [
      {
        machine_id: "mch_a",
        name: "acme-pc",
        state: "online",
        paused: false,
        places: [
          { container_id: SES, container_name: null, state: "running" },
          { container_id: "dev-0", container_name: "acme-dev", state: "running" },
          { container_id: "dev-1", container_name: null, state: "removed" },
        ],
      },
      { machine_id: "mch_b", name: "acme-note", state: "offline", paused: false, places: [] },
    ],
    containers: [{ machine_id: "mch_a", session_id: SES, repository: "acme/web", name: "画面の直し", state: "stopped" }],
    rows: [],
  } as unknown as SessionFeed;

  it("マシンごとに、セッション・削除していない開発コンテナ・「PC だけ」を並べ、今の値を読めるかを持つ", () => {
    expect(placesOf(feed).map((p) => [p.id, p.kind, p.name, p.live])).toEqual([
      [`mch_a/${SES}`, "session", "画面の直し（acme/web）", false],
      ["mch_a/dev-0", "dev", "acme-dev", true],
      ["mch_a/pc", "pc", "", true],
      ["mch_b/pc", "pc", "", false],
    ]);
  });
  it("最初は最後に開いたセッションを出し、一覧に無ければ先頭を出す", () => {
    const places = placesOf(feed);
    expect(defaultPlace(places, "mch_a/dev-0")?.id).toBe("mch_a/dev-0");
    expect(defaultPlace(places, "mch_x/ses_x")?.id).toBe(`mch_a/${SES}`);
    expect(defaultPlace([], null)).toBeNull();
  });
});

describe("行の組み立て", () => {
  const definition = { key: "flow.turns", description: "直す回数", description_en: "Fix rounds", unit: "回", class: "normal", scopes: ["user", "repo"], pending: true };
  const value = { key: "flow.turns", scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", merged: [], unused: [{ scope: "repo", value: "5", path: ".ndf/config.toml", reason: "overridden" }] };
  const reading = { values: [value, { ...value, key: "new.key", unused: [] }], definitions: [definition] } as unknown as Reading;
  const [row, unknown] = rowsOfReading(reading, "ja");

  it("効いている値と決めたスコープはそのままで、説明・単位・値の無いスコープを定義から足す", () => {
    expect(row).toMatchObject({ scope: "user", value: "3", description: "直す回数", unit: "回", pending: true, empty: [{ scope: "pc", allowed: false }, { scope: "container", allowed: false }] });
    expect(rowsOfReading(reading, "en")[0]?.description).toBe("Fix rounds");
    // 定義に無いキーも、値は出す
    expect(unknown).toMatchObject({ key: "new.key", value: "3", description: "", empty: [] });
  });
  it("選んだスコープの値は、使わなかった値からも引く", () => {
    expect([valueOfScope(row!, "user")?.value, valueOfScope(row!, "repo")?.value, valueOfScope(row!, "pc")]).toEqual(["3", "5", null]);
  });
  it("キーの最初の語でまとめ、キーと説明の語で探す", () => {
    expect(groupsOf([row!, unknown!]).map((g) => [g.group, g.rows.length])).toEqual([
      ["flow", 1],
      ["new", 1],
    ]);
    expect([matchesQuery(row!, "FLOW 回数"), matchesQuery(row!, "flow 無い語"), matchesQuery(row!, "")]).toEqual([true, false, true]);
  });
});

describe("値の表示", () => {
  it.each([
    ['"codex"', null, "codex"],
    ["true", null, "オン"],
    ["false", null, "オフ"],
    ["null", "回", "なし"],
    ["12000", "トークン", "12,000 トークン"],
    ["0.75", null, "0.75"],
    ['["a","b"]', "件", '["a","b"]'],
  ])("%s（単位 %s）は %s", (value, unit, text) => {
    expect(valueText(t, { value }, unit)).toBe(text);
  });
  it("送られなかった値は、値があることだけを出す", () => {
    expect(valueText(t, { value: null, omitted: "command" }, null)).toBe("設定あり（値は表示しません）");
    expect(valueText(t, { value: null, omitted: "too_large" }, null)).toBe("設定あり（大きいため表示しません）");
  });
});
