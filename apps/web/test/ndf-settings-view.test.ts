import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { createTranslator } from "../src/i18n/translate.ts";
import type { SessionFeed } from "../src/screens/local/session-feed.ts";
import { blockedOf, type Change, type Changes, changesAt, compareNdfVersion, currentOf, defaultPlace, draftOf, groupsOf, jsonOfDraft, latestChange, latestPull, matchesQuery, newestReading, type NdfPlace, placeOfScope, placesOf, type Pull, readersOf, repositoryNamesOf, rangeText, repositoryValueOf, rowsOfReading, type Scope, SCOPES, type SettingRow, statusOf, unusedKeysOf, userValueOf, valueOfScope, valueText, withDraft } from "../src/screens/ndf-settings-view.ts";

// ndf設定（R23）の見る場所と行の組み立て（#752）

type Reading = ListRow<"ndf_settings.list">;

const t = createTranslator("ja");
const REPO = { projectId: "prj_01935b4e-7c2a-7d10-8f3e-00000000a011", name: "acme/web" };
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
        ],
      },
      { machine_id: "mch_b", name: "acme-note", state: "offline", paused: false, places: [] },
    ],
    repositories: [
      { project_id: REPO.projectId, github_repo: "acme/web" },
      { project_id: REPO.projectId, github_repo: "acme/api" },
    ],
    containers: [
      { machine_id: "mch_a", session_id: SES, project_id: REPO.projectId, repository: "acme/web", name: "画面の直し", state: "stopped", consultation: null },
      { machine_id: "mch_a", session_id: "ses_c", project_id: REPO.projectId, repository: "acme/web", name: "相談", state: "running", consultation: { theme_id: "thm_a", web: false } },
      { machine_id: "mch_b", session_id: "ses_b", project_id: REPO.projectId, repository: "Acme/Notes", name: "相談", state: "running", consultation: { theme_id: "thm_a", web: false } },
    ],
    rows: [],
  } as unknown as SessionFeed;

  it("マシンごとに、リポジトリと「PC だけ」を並べ、コンテナ（自分で作成したコンテナも）は場所にしない（#1374）", () => {
    expect(placesOf(feed).map((p) => [p.id, p.kind, p.name, p.session, p.live])).toEqual([
      ["mch_a/acme/api", "repository", "acme/api", "none", true],
      ["mch_a/Acme/Notes", "repository", "Acme/Notes", "none", true],
      ["mch_a/acme/web", "repository", "acme/web", "running", true],
      ["mch_a/pc", "pc", "", "none", true],
      ["mch_b/acme/api", "repository", "acme/api", "none", false],
      ["mch_b/Acme/Notes", "repository", "Acme/Notes", "running", false],
      ["mch_b/acme/web", "repository", "acme/web", "none", false],
      ["mch_b/pc", "pc", "", "none", false],
    ]);
    expect(placesOf(feed).some((p) => p.container === "dev-0")).toBe(false);
  });
  it("repo の値は、そのリポジトリの動いているセッションから読み、無ければ「PC だけ」から読む", () => {
    const byId = new Map(placesOf(feed).map((p) => [p.id, p]));
    // 止まったふつうのセッションより、動いている相談のセッションから読む。変更の宛て先は、ふつうのセッションのときだけ
    expect(byId.get("mch_a/acme/web")).toMatchObject({ container: "ses_c", repository: null, sessionIds: [SES, "ses_c"] });
    expect(byId.get("mch_a/acme/api")).toMatchObject({ container: "pc", repository: null });
    const stopped = placesOf({ ...feed, containers: feed.containers.slice(0, 1) });
    expect(stopped.find((p) => p.id === "mch_a/acme/web")).toMatchObject({ container: SES, session: "stopped", live: false, repository: REPO });
  });
  it("ミッションのセッションは、開発のセッションと同じに変更の宛て先にする（#2422）", () => {
    const [, talk] = feed.containers;
    const [place] = placesOf({ ...feed, containers: [{ ...talk!, consultation: { ...talk!.consultation!, mission: true } }] }).filter((p) => p.id === "mch_a/acme/web");
    expect(place).toMatchObject({ container: "ses_c", repository: REPO });
  });
  it("最初は最後に開いたセッションのリポジトリを出し、無ければ動いているセッションのある場所、それも無ければ先頭を出す", () => {
    const places = placesOf(feed);
    expect(defaultPlace(places, { machineId: "mch_b", sessionId: "ses_b" })?.id).toBe("mch_b/Acme/Notes");
    expect(defaultPlace(places, { machineId: "mch_x", sessionId: "ses_x" })?.id).toBe("mch_a/acme/web");
    expect(defaultPlace(placesOf({ ...feed, containers: [] }), null)?.id).toBe("mch_a/acme/api");
    expect(defaultPlace([], null)).toBeNull();
  });
});

describe("スコープに要る場所（#1571）", () => {
  const running = { machine_id: "mch_b", session_id: "ses_b", project_id: REPO.projectId, repository: "acme/web", name: "直し", state: "running", consultation: null };
  const stopped = { ...running, machine_id: "mch_a", session_id: SES, state: "stopped" };
  const feedOf = (containers: object[]) =>
    ({
      machines: [
        { machine_id: "mch_a", name: "acme-pc", state: "online", paused: false, places: [] },
        { machine_id: "mch_b", name: "acme-note", state: "online", paused: false, places: [] },
        { machine_id: "mch_c", name: "acme-mini", state: "online", paused: false, places: [] },
      ],
      repositories: [
        { project_id: REPO.projectId, github_repo: "acme/web" },
        { project_id: REPO.projectId, github_repo: "acme/api" },
      ],
      containers,
    }) as unknown as SessionFeed;
  const places = placesOf(feedOf([stopped, running]));
  const none = { machineId: null, repository: null };

  it("所有PC では「PC だけ」を読み、選んだ PC を保つ", () => {
    expect(placeOfScope(places, "pc", none)?.id).toBe("mch_a/pc");
    expect(placeOfScope(places, "pc", { machineId: "mch_b", repository: "acme/api" })?.id).toBe("mch_b/pc");
  });
  it("リポジトリの所有PC は、そのリポジトリのセッションのある PC から選び、初めは動いているセッションのある PC にする", () => {
    expect(repositoryNamesOf(places)).toEqual(["acme/api", "acme/web"]);
    expect(readersOf(places, "acme/web").map((p) => p.machineId)).toEqual(["mch_a", "mch_b"]);
    expect(placeOfScope(places, "repo", none)?.id).toBe("mch_b/acme/web");
    expect(placeOfScope(places, "repo", { machineId: "mch_c", repository: "acme/web" })?.id).toBe("mch_b/acme/web");
    // 前に選んだ PC が候補にあれば保つ
    expect(placeOfScope(places, "repo", { machineId: "mch_a", repository: "acme/web" })?.id).toBe("mch_a/acme/web");
  });
  it("セッションの無いリポジトリでは、すべての PC を候補にする", () => {
    expect(readersOf(places, "acme/api").map((p) => p.machineId)).toEqual(["mch_a", "mch_b", "mch_c"]);
    expect(placeOfScope(places, "repo", { machineId: "mch_c", repository: "acme/api" })?.id).toBe("mch_c/acme/api");
  });
  it("リポジトリが 1 つも無ければ、場所は無い", () => {
    expect(placeOfScope(placesOf({ ...feedOf([]), repositories: [] }), "repo", none)).toBeNull();
  });
});

describe("ユーザーのスコープの定義（#1571）", () => {
  const readingOf = (machine_id: string, ndf_version: string | null, definitions: [] | null, read_at = "2026-01-02T00:00:00.000Z") => ({ machine_id, ndf_version, definitions, read_at });

  it("PC ごとに NDF の版が違えば、いちばん新しい NDF の定義を使う", () => {
    expect(newestReading([readingOf("mch_a", "12.3.19", []), readingOf("mch_b", "12.10.0", []), readingOf("mch_c", "12.4.0", [])])?.machine_id).toBe("mch_b");
  });
  it("定義の届いていない読み取りは使わず、1 つも無ければ null", () => {
    expect(newestReading([readingOf("mch_a", "12.3.19", []), readingOf("mch_b", "13.0.0", null)])?.machine_id).toBe("mch_a");
    expect(newestReading([readingOf("mch_b", "13.0.0", null)])).toBeNull();
  });
  it("同じ版なら、新しく読んだものを使う", () => {
    expect(newestReading([readingOf("mch_a", "12.3.19", [], "2026-01-01T00:00:00.000Z"), readingOf("mch_b", "12.3.19", [], "2026-01-02T00:00:00.000Z")])?.machine_id).toBe("mch_b");
  });
  it("版は数の並びで比べ、分からない版を古いものとする", () => {
    expect([compareNdfVersion("12.10.0", "12.9.1") > 0, compareNdfVersion("12.3", "12.3.0") < 0, compareNdfVersion(null, "0.0.1") < 0, compareNdfVersion("12.3.19", "12.3.19")]).toEqual([true, true, true, 0]);
  });
  it("ユーザーの値は nd-factory の正本から引き、読めなければ PC に届いた写しから引く", () => {
    const row = { key: "flow.turns", scope: "repo", value: "5", unused: [{ scope: "user", value: "3", reason: "overridden" }] } as unknown as SettingRow;
    expect(userValueOf(row, { user_values: [{ key: "flow.turns", value: "4" }] })).toBe("4");
    expect(userValueOf(row, { user_values: [] })).toBeNull();
    expect(userValueOf(row, null)).toBe("3");
  });
});

describe("行の組み立て", () => {
  const definition = { key: "flow.turns", description: "直す回数", description_en: "Fix rounds", unit: "回", class: "normal", scopes: ["user", "repo"], pending: true };
  const value = { key: "flow.turns", scope: "user", value: "3", path: "~/.config/ndf/settings/user.toml", merged: [], unused: [{ scope: "repo", value: "5", path: ".ndf/config.toml", reason: "overridden" }] };
  const reading = { values: [value, { ...value, key: "new.key", unused: [] }], definitions: [definition] } as unknown as Reading;
  const [row, unknown] = rowsOfReading(reading, "ja");

  it("効いている値と決めたスコープはそのままで、説明・単位・値の無いスコープを定義から足す", () => {
    expect(row).toMatchObject({ scope: "user", value: "3", description: "直す回数", unit: "回", pending: true, empty: [{ scope: "pc", allowed: false }] });
    expect(rowsOfReading(reading, "en")[0]?.description).toBe("Fix rounds");
    // 定義に無いキーも、値は出す
    expect(unknown).toMatchObject({ key: "new.key", value: "3", description: "", empty: [] });
  });
  it("使わないキーのうち、廃止したコンテナのスコープに残っている値を分ける（#1196）", () => {
    const left = { key: "flow.turns", scope: "container", path: "~/.config/ndf/settings/container.json" };
    const other = { key: "future.key", scope: "user", path: "~/.config/ndf/settings/user.json" };
    expect(unusedKeysOf([other, left])).toEqual({ unknown: [other], retired: [left] });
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

describe("変更できるか", () => {
  const definition = { key: "flow.turns", class: "normal", scopes: ["user", "pc", "repo"], pending: false, settable: true, rule: { type: "integer" } };
  const blocked = (over: object | null, scope: Scope = "pc", writable: boolean | null = null, repository: NdfPlace["repository"] = null) => blockedOf({ definition: over === null ? undefined : { ...definition, ...over } } as unknown as SettingRow, scope, { repository }, writable === null ? null : { repository_writable: writable });

  it("ふつうの区分で、欄を作れて、そのスコープに置けるキーだけを変えられる。ほかは理由を返す", () => {
    expect(blocked({})).toBeNull();
    expect(blocked({}, "user")).toBeNull();
    expect([blocked({}, "repo"), blocked({}, "repo", true, REPO), blocked({}, "repo", false, REPO)]).toEqual(["noRepository", null, "runtimeRepository"]);
    expect(blocked({ scopes: ["repo"] })).toBe("notAllowed");
    expect(blocked({ managed: "concurrency" }, "user")).toBe("managed");
    expect(blocked({ pending: true })).toBe("pending");
    expect(blocked({ settable: undefined })).toBe("runtime");
    expect(blocked({ class: "guard" })).toBe("class");
    // 版が古くても、見る場所にリポジトリが無くても、キーの性質の理由を先に返す
    expect([blocked({ class: "command", settable: undefined }), blocked({ class: "guard" }, "repo"), blocked({ settable: false }, "repo")]).toEqual(["class", "class", "form"]);
    expect(blocked({ class: "brand_new" })).toBe("class");
    expect(blocked({ settable: false })).toBe("form");
    expect(blocked({ rule: undefined })).toBe("form");
    expect(blocked(null)).toBe("unknown");
  });

  it("選べるスコープに、廃止したコンテナのスコープは無い（#1196）", () => {
    expect(SCOPES).toEqual(["user", "pc", "repo"]);
    // NDF がコンテナに置けると答える前の定義でも、所有PC の値はリポジトリの版によらず変えられる
    expect([blocked({ scopes: ["user", "pc", "container", "repo"] }), blocked({}, "pc", false)]).toEqual([null, null]);
  });
});

describe("入力欄", () => {
  it("欄の文と値を、型ごとに行き来する。空と、数でない文は値にしない", () => {
    expect([draftOf({ type: "string" }, '"a b"'), draftOf({ type: "integer" }, "300000"), draftOf({ type: "boolean" }, "true"), draftOf({ type: "string", enum: ["low"] }, '"low"'), draftOf({ type: "integer" }, null)]).toEqual(["a b", "300000", "true", '"low"', ""]);
    expect([jsonOfDraft({ type: "string" }, "12"), jsonOfDraft({ type: "integer" }, " 12 "), jsonOfDraft({ type: "boolean" }, "false"), jsonOfDraft({ type: "string", enum: ["low"] }, '"low"')]).toEqual(['"12"', "12", "false", '"low"']);
    expect([jsonOfDraft({ type: "integer" }, ""), jsonOfDraft({ type: "integer" }, "12回")]).toEqual([null, null]);
  });
  it("範囲は、決めてある端だけを出す", () => {
    expect(rangeText(t, { type: "integer", minimum: 1, maximum: 9 })).toBe("1 以上、9 以下");
    expect(rangeText(t, { type: "number", exclusiveMinimum: 0, maximum: Number.MAX_VALUE })).toBe("0 より大きい");
    expect(rangeText(t, { type: "string" })).toBe("");
  });
});

describe("変更の様子", () => {
  const READ = "2026-01-02T00:10:00.000Z";
  const change = (over: Partial<Change> = {}): Change => ({ change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000c001", scope: "pc", key: "flow.turns", value: "8", state: "applied", current: null, text: "", delivered: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:05:00.000Z", ...over }) as Change;
  const changesOf = (changes: Change[], user_values: Changes["user_values"] = []): Changes => ({ machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", repository_writable: true, user_values, user_problems: [], changes, pulls: [] }) as Changes;

  it("見ている場所の値が、PC へ書いた後に届いて、初めて反映済みになる", () => {
    expect(statusOf(change(), READ)).toBe("done");
    expect(statusOf(change({ updated_at: "2026-01-02T00:11:00.000Z" }), READ)).toBe("waiting");
    expect(statusOf(change({ state: "handed" }), READ)).toBe("waiting");
    expect(statusOf(change({ state: "conflict" }), READ)).toBe("conflict");
    // ユーザーの変更は、この PC が受け取った時刻で見る
    expect(statusOf(change({ scope: "user", delivered: { done: 1, total: 2, here_at: null } }), READ)).toBe("waiting");
    expect(statusOf(change({ scope: "user", delivered: { done: 2, total: 2, here_at: "2026-01-02T00:06:00.000Z" } }), READ)).toBe("done");
    // 新しい変更は、その値を読み直すまで反映前（#967）
    expect(statusOf(change({ scope: "user", delivered: { done: 2, total: 2, here_at: "2026-01-02T00:11:00.000Z" } }), READ)).toBe("waiting");
  });

  it("見ていた値は、ユーザーは nd-factory の値、所有PC は届いた値か、書き終えてまだ届いていない値にする", () => {
    const row = { key: "flow.turns", scope: "pc", value: "5", unused: [{ scope: "user", value: "3" }] } as unknown as SettingRow;
    expect(currentOf(row, "user", changesOf([]), READ)).toBeNull();
    expect(currentOf(row, "user", changesOf([], [{ key: "flow.turns", value: "4" }]), READ)).toBe("4");
    expect(currentOf(row, "pc", changesOf([]), READ)).toBe("5");
    expect(currentOf(row, "pc", changesOf([change({ updated_at: "2026-01-02T00:11:00.000Z" })]), READ)).toBe("8");
    expect(currentOf(row, "pc", changesOf([change({ state: "pending" })]), READ)).toBe("5");
  });

  it("行に出す変更は、同じスコープとキーの新しいもの。取り下げたものは除く", () => {
    const old = change({ value: "7" });
    expect(latestChange(changesOf([change({ state: "withdrawn" }), old]), "pc", "flow.turns")).toBe(old);
    expect(latestChange(changesOf([old]), "user", "flow.turns")).toBeUndefined();
  });
});

describe("リポジトリの変更", () => {
  const pull = (over: Partial<Pull>): Pull => ({ change_id: "nsc_01935b4e-7c2a-7d10-8f3e-00000000c001", repository: "acme/Web", changes: [{ key: "flow.turns", value: "8" }], state: "open", number: 42, conflicts: [], problem: null, text: "", created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", ...over }) as Pull;
  const changesOf = (pulls: Pull[]) => ({ changes: [], pulls }) as unknown as Changes;
  const row = { key: "flow.turns", scope: "repo", value: "5", unused: [] } as unknown as SettingRow;

  it("今の値は、開いている Pull Request の値、無ければリポジトリのファイルの値にする", () => {
    expect(repositoryValueOf(row, changesOf([]))).toBe("5");
    expect(repositoryValueOf(row, changesOf([pull({})]))).toBe("8");
    expect(repositoryValueOf(row, changesOf([pull({ changes: [{ key: "flow.turns", value: null }] })]))).toBeNull();
    // 後の変更が作れなくても、前の Pull Request は開いている
    expect(repositoryValueOf(row, changesOf([pull({ state: "conflict", changes: [{ key: "flow.turns", value: "9" }] }), pull({})]))).toBe("8");
    for (const state of ["merged", "closed", "failed", "withdrawn", "expired"] as const) expect(repositoryValueOf(row, changesOf([pull({ state })]))).toBe("5");
  });

  it("行に出すのは、このキーを含む新しいもの。見ているリポジトリのものだけで、取り下げたものは除く", () => {
    const mine = pull({});
    const all = changesOf([pull({ state: "withdrawn" }), pull({ changes: [{ key: "other", value: "1" }] }), mine, pull({ repository: "acme/api" })]);
    expect(latestPull(all, "flow.turns")).toBe(mine);
    expect(changesAt(all, { repository: REPO }, "repo").pulls).toHaveLength(3);
    expect(changesAt(all, { repository: null }, "repo").pulls).toEqual([]);
    // ユーザーのスコープでは、リポジトリの変更を出さない（#1571）
    expect(changesAt(all, { repository: REPO }, "user").pulls).toEqual([]);
  });

  it("変更をためる。見ていた値に戻したら外す", () => {
    const one = withDraft({}, "flow.turns", "8", "5");
    expect(withDraft(one, "flow.mode", null, '"low"')).toEqual({ "flow.turns": { value: "8", expected: "5" }, "flow.mode": { value: null, expected: '"low"' } });
    expect(withDraft(one, "flow.turns", "5", "5")).toEqual({});
  });
});
