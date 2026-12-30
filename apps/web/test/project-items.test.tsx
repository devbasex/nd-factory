import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buttonNamed, click, typeInto, unmountAll } from "./support/render.tsx";
import { deviceOf, handlerOf, list, pressQuick, PROJECT, PROJECT_ID, REPOSITORIES, resetBrowser, rowsReady, section, settingsScreen, TEAM_B, type Row, until } from "./support/project-settings-world.tsx";

// プロジェクトの設定の 8 項目の行と、足りないものの欄（docs/nd-factory/project-settings.md の「項目の行」。#2317）

beforeEach(resetBrowser);
afterEach(unmountAll);

const secret = (n: number, name: string, has_value = true): Row => ({ secret_id: `sec_01935b4e-7c2a-7d10-8f3e-00000000f40${n}`, holder: "project", holder_id: PROJECT_ID, name, kind: "env", delivery: "always", description: null, project_ids: null, has_value, tool: null, value_updated_at: null, sso_region: null, updated_by: "usr_example-a", updated_at: "2026-01-02T23:00:00.000Z", version: 1 });
const CONTAINER: Row = { project_id: PROJECT_ID, machine_id: "mch_a", session_id: "ses_a", consultation: null, state: "running", repository: "acme/web", updated_at: "2026-01-02T23:00:00.000Z" };
const pull = (state: string): Row => ({ change_id: "chg_a", repository: "acme/web", state, dockerfile: "write", dockerfile_conflict: { current: "FROM x\n" }, changes: [], number: null, problem: null, text: "" });
const CLOUD = { issuer: "https://api.example.com/oidc/cloud", subject: "acme", aws: null, gcp: null };
const AWS = { role_arn: "arn:aws:iam::123456789012:role/acme-deploy", delivery: "ask" };

/** 項目を読めた値の組。pulls は、イメージの Pull Request を作れるセッションがあるときの変更の一覧 */
const world = ({ project = {}, secrets = [], pulls = null }: { project?: Row; secrets?: Row[]; pulls?: Row[] | null }) =>
  handlerOf({
    "projects.get": () => ({ ok: true, item: { ...PROJECT, cloud_federation: CLOUD, ...project } }),
    "secrets.list": () => list(secrets),
    "session_containers.list": () => list(pulls === null ? [] : [CONTAINER]),
    "ndf_setting_changes.get": () => ({ ok: true, item: { changes: [], pulls: pulls ?? [] } }),
  });

const fieldNamed = (within: HTMLElement, name: RegExp) => [...within.querySelectorAll<HTMLInputElement>("input, textarea")].find((e) => name.test(e.labels?.[0]?.textContent ?? ""));
const row = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-item="${id}"]`)!;
/** 行の並びの順に、項目・印・今の値 */
const rows = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-item]")].map((el) => [el.dataset["item"], el.dataset["itemState"], el.querySelector(".nd-settings-name small")?.textContent ?? null]);
const need = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="need"]')!;
const opened = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-item]")].filter((el) => el.querySelector(".nd-settings-head")?.getAttribute("aria-expanded") === "true").map((el) => el.dataset["item"]);
const toggle = (host: HTMLElement, id: string) => click(row(host, id).querySelector(".nd-settings-head"));

describe("8 項目の印と今の値", () => {
  it("済んでいれば、どの項目も設定済みと今の値を出し、足りないものは無いと出す", async () => {
    const transfer = { transfer_id: "trf_a", to_team_id: TEAM_B, to_team_name: "acme-lab", state: "waiting", created_at: "2026-01-02T03:00:00.000Z" };
    const { host } = settingsScreen(world({ project: { shared_document_repository: "acme/reports", cloud_federation: { ...CLOUD, aws: AWS }, transfer }, secrets: [secret(1, "SLACK_BOT_TOKEN"), secret(2, "NPM_TOKEN")], pulls: [pull("merged")] }));
    await until(() => expect(row(host, "session-image").dataset["itemState"]).toBe("done"));
    expect(rows(host)).toEqual([
      ["repositories", "done", "acme/web ・ サブ 1 件"],
      ["secrets", "done", "SLACK_BOT_TOKEN ・ NPM_TOKEN"],
      ["shared-documents", "done", "acme/reports"],
      ["session-image", "done", expect.stringContaining("マージ")],
      ["cloud-federation", "done", "AWS"],
      ["name", "done", PROJECT["name"]],
      ["assignment", "done", "acme ・ acme-lab へ移管（受け入れ待ち）"],
      ["danger", "unknown", "元に戻せない操作"],
    ]);
    expect(need(host).textContent).toBe("足りないものはありません");
  });

  it("決めていないものは未設定にし、足りないものの欄に名前だけを並べる", async () => {
    const { host } = settingsScreen(world({ pulls: [] }));
    await until(() => expect(row(host, "session-image").dataset["itemState"]).toBe("unset"));
    expect(rows(host).slice(1, 5)).toEqual([
      ["secrets", "unset", "シークレットはまだありません"],
      ["shared-documents", "unset", "設定されていません"],
      ["session-image", "unset", "この設定から作成した Pull Request はありません"],
      ["cloud-federation", "unset", "設定されていません"],
    ]);
    expect([...need(host).querySelectorAll("button")].map((b) => b.textContent)).toEqual(["シークレット", "共有文書の置き場", "セッションのイメージ", "クラウドの連携"]);
    expect(need(host).querySelector("strong")).toBeNull();
    // 名前を押すと、その項目が開き、見出しへフォーカスが移る
    click(need(host).querySelectorAll("button")[3]);
    expect(opened(host)).toEqual(["cloud-federation"]);
    expect(document.activeElement).toBe(row(host, "cloud-federation").querySelector(".nd-settings-head"));
  });

  it("値の無いシークレットと、中身の食い違いで作れなかった Pull Request は要対応にし、1 件ずつ「対応する」を添える", async () => {
    const { host } = settingsScreen(world({ secrets: [secret(1, "SLACK_BOT_TOKEN"), secret(2, "NPM_TOKEN", false), secret(3, "SENTRY_TOKEN", false)], pulls: [pull("conflict")] }));
    await until(() => expect(row(host, "session-image").dataset["itemState"]).toBe("action"));
    expect(rows(host)[1]).toEqual(["secrets", "action", "シークレット NPM_TOKEN ・ SENTRY_TOKEN の値がありません"]);
    expect([...need(host).querySelectorAll("strong")].map((s) => s.textContent)).toEqual(["シークレット NPM_TOKEN の値がありません", "シークレット SENTRY_TOKEN の値がありません", "セッションのイメージの Pull Request を作成できませんでした"]);
    // 上の「次に必要な対応」には重ねない
    expect(host.querySelector('[data-part="next"]')).toBeNull();
    // 押すと、そのシークレットの値の欄が開く
    click(need(host).querySelectorAll("button")[1]);
    expect(opened(host)).toEqual(["secrets"]);
    expect(row(host, "secrets").querySelector('[data-secret="SENTRY_TOKEN"] [data-save-field] input')).toBe(document.activeElement);
  });

  it("読めない項目には印も値も出さず、足りないものが無いとは言い切らない", async () => {
    const handler = world({ project: { shared_document_repository: "acme/reports", cloud_federation: null } });
    const { host, named } = settingsScreen((name, item) => (name === "secrets.list" ? { ok: false, status: 503, reason: "unavailable" } : handler(name, item)));
    await until(() => expect(section(host, "secrets").textContent).toContain("もう一度"));
    expect(named("session_containers.list")).toHaveLength(1);
    expect(rows(host).filter(([, state]) => state === "unknown")).toEqual([
      ["secrets", "unknown", null],
      ["session-image", "unknown", null],
      ["danger", "unknown", "元に戻せない操作"],
    ]);
    // 連携を使わない設置では、行ごと出さない
    expect(row(host, "cloud-federation")).toBeNull();
    expect(need(host).textContent).toBe("読めた項目に、足りないものはありません");
  });
});

describe("項目の行の動き", () => {
  it("項目は 1 つだけ開く。行のボタンの候補は項目を開かずに 1 つだけ出し、項目を開くと消える", async () => {
    const { host } = settingsScreen(world({}));
    await rowsReady(host);
    expect(opened(host)).toEqual([]);
    toggle(host, "assignment");
    toggle(host, "danger");
    expect(opened(host)).toEqual(["danger"]);
    toggle(host, "danger");
    pressQuick(host, "repositories");
    pressQuick(host, "shared-documents");
    expect(opened(host)).toEqual([]);
    expect([...host.querySelectorAll('[data-part="below"]')].map((el) => el.closest<HTMLElement>("[data-item]")!.dataset["item"])).toEqual(["shared-documents"]);
    toggle(host, "name");
    expect(host.querySelector('[data-part="below"]')).toBeNull();
  });

  it("「編集」は名前の欄へ、「登録」はシークレットの登録の欄へ、項目を開いてフォーカスを移す。閉じて開き直しても欄は開き直さない", async () => {
    const { host } = settingsScreen(world({}));
    await until(() => expect(row(host, "secrets").dataset["itemState"]).toBe("unset"));
    pressQuick(host, "name");
    expect(opened(host)).toEqual(["name"]);
    expect(document.activeElement).toBe(section(host, "name").querySelector("input"));
    pressQuick(host, "secrets");
    expect(opened(host)).toEqual(["secrets"]);
    expect(section(host, "secrets").contains(document.activeElement)).toBe(true);
    const cancel = () => [...section(host, "secrets").querySelectorAll("button")].find((b) => b.textContent === "キャンセル");
    click(cancel());
    toggle(host, "secrets");
    toggle(host, "secrets");
    expect(cancel()).toBeUndefined();
  });

  // 保留の間はページの中身を描かないので、欄の状態は消える。開くよう頼んだ欄だけを開き直す（入力の値は残さない）
  describe("見られるかを確かめ直す間、ページが保留になったとき", () => {
    /** 失効の世代を進めて保留にし、行が作り直されるまで待つ */
    const holdOnce = async (host: HTMLElement) => {
      const before = row(host, "secrets");
      window.localStorage.setItem("nd-authz-gen", String(Number(window.localStorage.getItem("nd-authz-gen") ?? "0") + 1));
      act(() => void window.dispatchEvent(new Event("focus")));
      await until(() => {
        expect(row(host, "secrets")).not.toBeNull();
        expect(row(host, "secrets")).not.toBe(before);
        expect(row(host, "secrets").dataset["itemState"]).not.toBe("unknown");
      });
    };
    const search = (host: HTMLElement) => section(host, "secrets").querySelector('[data-part="secret-tools"] input');

    it("行の「登録」で開いた登録の欄を、戻ったときに開き直す。閉じた後は開き直さない", async () => {
      const { host } = settingsScreen(world({}));
      await until(() => expect(row(host, "secrets").dataset["itemState"]).toBe("unset"));
      pressQuick(host, "secrets");
      expect(search(host)).not.toBeNull();
      await holdOnce(host);
      expect(search(host)).not.toBeNull();
      click([...section(host, "secrets").querySelectorAll("button")].find((b) => b.textContent === "キャンセル"));
      expect(search(host)).toBeNull();
      await holdOnce(host);
      expect(search(host)).toBeNull();
    });

    // 送った後に作り直した部品は、確定を受け取れない。登録の欄を開き直すと、登録できた行が空の欄に隠れる（#3538）
    it("登録を送った後に保留になったら、登録の欄を開き直さず、登録できた行を出す", async () => {
      const secrets: Row[] = [];
      let confirm = () => {};
      const { host, named } = settingsScreen((name, item) => {
        if (name !== "secrets.create") return world({ secrets })(name, item);
        return new Promise((resolve) => {
          confirm = () => {
            secrets.push(secret(1, "ACME_API_KEY"));
            resolve({ ok: true, item: secrets[0] });
          };
        });
      });
      await until(() => expect(row(host, "secrets").dataset["itemState"]).toBe("unset"));
      pressQuick(host, "secrets");
      typeInto(search(host), "ACME_API_KEY");
      const form = () => section(host, "secrets").querySelector<HTMLElement>('[data-part="secret-form"]')!;
      typeInto(form().querySelector('input[type="password"]'), "example-secret-value");
      typeInto(fieldNamed(form(), /^何のキーか/), "見本の用途");
      click(buttonNamed(form(), "登録"));
      await until(() => expect(named("secrets.create")).toHaveLength(1));
      await holdOnce(host);
      confirm();
      await until(() => expect(section(host, "secrets").querySelector('[data-secret="ACME_API_KEY"]')).not.toBeNull());
      expect(search(host)).toBeNull();
    });

    it("値の無いシークレットの値の欄は、一覧を読めてから同じ欄を開き直し、登録の欄にしない", async () => {
      const { host } = settingsScreen(world({ secrets: [secret(1, "ACME_API_KEY", false)] }));
      await until(() => expect(row(host, "secrets").dataset["itemState"]).toBe("action"));
      const value = () => section(host, "secrets").querySelector("[data-save-field] input, [data-save-field] textarea");
      click(need(host).querySelector(`[data-need="${secret(1, "ACME_API_KEY")["secret_id"] as string}"] button`));
      expect(value()).not.toBeNull();
      await holdOnce(host);
      expect(value()).not.toBeNull();
      expect(search(host)).toBeNull();
    });
  });

  it("変えた結果は、変えた項目の行のすぐ下にだけ出し、ほかの項目を開くと消える", async () => {
    const { host, named } = settingsScreen(world({ project: { shared_document_repository: "acme/reports" } }));
    await rowsReady(host);
    toggle(host, "shared-documents");
    click([...section(host, "shared-documents").querySelectorAll("button")].find((b) => b.textContent === "設定を削除"));
    await until(() => expect(row(host, "shared-documents").querySelector('[data-part="below"] [role="status"]')?.textContent).toBe("共有文書の置き場の設定を削除しました"));
    expect(named("shared_document_places.update")).toHaveLength(1);
    expect(host.querySelectorAll('[data-part="below"]')).toHaveLength(1);
    toggle(host, "name");
    expect(host.querySelector('[data-part="below"]')).toBeNull();
  });

  it("メンバーには、行のボタン・足りないものの欄・セッションのイメージ・危険な操作を出さない", async () => {
    const { host, named } = settingsScreen(world({ secrets: [secret(1, "NPM_TOKEN", false)] }), { role: "member" });
    await until(() => expect(row(host, "secrets").dataset["itemState"]).toBe("action"));
    expect(rows(host).map(([id]) => id)).toEqual(["repositories", "secrets", "shared-documents", "cloud-federation", "name", "assignment"]);
    expect(host.querySelectorAll('[data-part="quick"], [data-part="need"], [data-part="next"]')).toHaveLength(0);
    expect(host.querySelector('[data-part="owner-only"]')?.textContent).toContain("変更できるのはオーナーだけです");
    expect(host.querySelector('[data-part="project-team"]')?.textContent).toBe("acme ・ メンバー");
    expect(named("session_containers.list")).toHaveLength(0);
  });

  it("確定待ちにした移管は、閉じた「所属チーム」の行からも分かる", async () => {
    const { device } = deviceOf();
    const pendingDevice = { ...device, pendingOf: async (id: string) => (id === PROJECT_ID ? { answerTag: "tag-1", deadline: "2026-01-03T00:00:00.000Z" } : null) } as typeof device;
    const { host } = settingsScreen(world({}), { device: pendingDevice });
    await until(() => expect(rows(host).find(([id]) => id === "assignment")?.[2]).toBe("acme ・ オンラインになってから確定"));
    expect(row(host, "danger")).toBeNull();
  });

  it("メインのリポジトリを先頭に出し、サブが無ければ数を出さない", async () => {
    const { host } = settingsScreen((name, item) => (name === "repositories.list" ? list(REPOSITORIES.filter((r) => r["primary"] === true)) : world({})(name, item)));
    await rowsReady(host);
    expect(rows(host)[0]).toEqual(["repositories", "done", "acme/web"]);
  });
});

describe("ページの知らせと、読めないとき（現状固定。#3194）", () => {
  it("作った後に開いたときだけ「作りました」を出し、見出しへフォーカスを移す", async () => {
    const { host } = settingsScreen(world({}), { at: { pathname: "/", state: { created: true } } });
    await rowsReady(host);
    expect(host.querySelector("p[data-created]")?.textContent).toBe("プロジェクトを作成しました");
    expect(document.activeElement).toBe(host.querySelector("[data-pane-title]"));
    unmountAll();
    const direct = settingsScreen(world({}));
    await rowsReady(direct.host);
    expect(direct.host.querySelector("p[data-created]")).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it("プロジェクトを読めなければ、行を出さずに枠の名前と「もう一度」を出し、押すと読み直す", async () => {
    let down = true;
    const handler = world({});
    const { host } = settingsScreen((name, item) => (down && name === "projects.get" ? { ok: false, status: 503, reason: "unavailable" } : handler(name, item)));
    const retry = () => [...host.querySelectorAll("button")].find((b) => b.textContent === "もう一度");
    await until(() => expect(retry()).toBeDefined());
    expect(host.querySelectorAll('[data-item], [data-state="rows"], [data-part="project-team"]')).toHaveLength(0);
    expect(host.querySelector("[data-pane-title]")?.textContent).toBe("acme-web");
    down = false;
    click(retry());
    await rowsReady(host);
    expect(host.querySelector('[data-part="project-team"]')?.textContent).toBe("acme ・ オーナー");
  });

  it("確定待ちの件が後の送信で拒まれたら、その理由を「所属チーム」の行のすぐ下に出す", async () => {
    const device = { ...deviceOf().device, takeRejection: (id: string) => (id === PROJECT_ID ? "project_transfer_in_progress" : null) } as ReturnType<typeof deviceOf>["device"];
    const { host } = settingsScreen(world({}), { device });
    await until(() => expect(row(host, "assignment").querySelector('[data-part="below"] [role="alert"]')?.textContent).toBe("プロジェクトを別のチームへ移管している途中です"));
    expect(host.querySelectorAll('[data-part="below"]')).toHaveLength(1);
  });

  it("検証環境の行は、フィーチャートグルが On のときだけ、クラウドの連携の次に出す", async () => {
    const handler = world({});
    const flagged = settingsScreen((name, item) => (["local_envs.list", "machines.list"].includes(name) ? list([]) : handler(name, item)), { flags: new Map([["local_environment", true]]) });
    await rowsReady(flagged.host);
    expect(rows(flagged.host).map(([id]) => id).slice(-4)).toEqual(["local-env", "name", "assignment", "danger"]);
    unmountAll();
    const without = settingsScreen(handler);
    await rowsReady(without.host);
    expect(row(without.host, "local-env")).toBeNull();
  });
});
