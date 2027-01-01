// @vitest-environment jsdom
import { subProblemCode } from "@nd-factory/contracts/rows/local/sub-patrols";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { isProgressDocked, useSessionControl } from "../src/screens/local/session-control.tsx";
import { SessionFrontNotices } from "../src/screens/local/session-front-notices.tsx";
import { LocalSessionHead } from "../src/screens/local/session-head.tsx";
import { MenuToggle } from "../src/ui/menu.tsx";
import { capacityTextOf, capacityWords, refusedAtLimit } from "./support/capacity.ts";
import { click, NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 会話の見出しからのセッションの操作（#667・#1440・#1494・#1908）。押したときに送る指示と、マシンが進めた行ごとに見出しへ出すもの。
// マシンの進みは、行を差し替えて描き直して表す。ページの移動は session-app.test.tsx、配置は e2e（session-control.spec.ts）で確かめる

type Row = Record<string, unknown>;
type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const IDS = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e410" };
const GIVEN = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
const ASKED = "sec_01935b4e-7c2a-7d10-8f3e-00000000f402";
const secret = (secret_id: string, name: string, over: Row = {}) => ({ secret_id, holder: "team", name, kind: "env", delivery: "ask", has_value: true, ...over });
const OFFERED = [secret(GIVEN, "ACME_REGISTRY_TOKEN", { delivery: "always" }), secret(ASKED, "ACME_API_KEY"), secret("sec_01935b4e-7c2a-7d10-8f3e-00000000f403", "ACME_MISSING", { has_value: false })];

const machineOf = (over: Row = {}) => ({ machine_id: IDS.machine_id, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], ...over }) as unknown as MachineRow;
const containerOf = (over: Row = {}) =>
  ({ ...IDS, project_id: "prj_a", repository: "acme/web", branch: null, name: null, short_id: 12, state: "running", step: null, problem: null, unsaved: null, consultation: null, updated_at: new Date(NOW).toISOString(), ...over }) as unknown as ContainerRow;
const SESSION = { machine_id: IDS.machine_id, container_id: IDS.session_id, session_id: "claude-1", place: { name: "web" }, place_state: "running", agent_id: null, name: "acme-organizer", role: "organizer", started_at: "2026-01-02T00:00:00.000Z", last_chunk_at: null, status: null, state: null, open_questions: [] };

type HeadProps = Parameters<typeof LocalSessionHead>[0];
const DETAIL = <MenuToggle icon="detail" checked={false} onChange={() => {}}>{"内部の行と思考を表示"}</MenuToggle>;

function Head({ client, container, machine, queue = null }: { client: RouteClient<"R17">; container: ContainerRow; machine: MachineRow; queue?: HeadProps["queue"] }) {
  const control = useSessionControl({ client, io, container, machine, teamId: "team_a", returnTo: "/", reload: () => {} });
  const rest = { session: SESSION, branch: null, state: "idle", ended: false, reload: () => {}, panelToggle: null, detailToggle: DETAIL, onScenarios: null } as unknown as HeadProps;
  return (
    <div data-docked={control !== null && isProgressDocked(control)}>
      <LocalSessionHead {...rest} client={client} io={io} machine={machine} container={container} control={control} noticesDocked={false} queue={queue} />
    </div>
  );
}

function show(over: Row = {}, { machine = {}, secrets = OFFERED, give = { ok: true, item: IDS } }: { machine?: Row; secrets?: unknown[]; give?: unknown } = {}) {
  const accepted = () => ({ ok: true, item: IDS });
  const { client, calls } = clientOf({
    "session_containers.stop": accepted,
    "session_containers.restart": accepted,
    "session_containers.resume": accepted,
    "session_containers.delete": accepted,
    "session_secrets.list": () => ({ ok: true, items: secrets, next_cursor: null }),
    "session_secrets.give": () => give,
  });
  const head = (row: Row, queue: Row | null = null) => <Head client={client as unknown as RouteClient<"R17">} container={containerOf(row)} machine={machineOf(machine)} queue={queue as HeadProps["queue"]} />;
  const { host, rerender } = render(head(over));
  const part = (name: string) => host.querySelector<HTMLElement>(`[data-part="${name}"]`);
  const textOf = (name: string) => part(name)?.textContent ?? null;
  const names = () => [...host.querySelectorAll('[data-control] .nd-menu-name')].map((name) => name.textContent);
  const pressIn = async (scope: Element | null, name: string) => {
    click([...(scope?.querySelectorAll("button") ?? [])].find((button) => button.textContent === name));
    await settle();
  };
  const openMenu = () => click(host.querySelector(".nd-head-menu .nd-menu-button"));
  const forceMode = () => [...host.querySelectorAll<HTMLInputElement>('input[role="switch"]')].find((input) => input.closest("label")?.textContent === "強制モード") ?? null;
  return {
    host,
    part,
    textOf,
    names,
    openMenu,
    forceMode,
    become: (row: Row, queue: Row | null = null) => rerender(head(row, queue)),
    docked: () => host.querySelector("[data-docked]")!.getAttribute("data-docked") === "true",
    dialog: () => host.querySelector<HTMLElement>("dialog"),
    pressIn,
    /** 「⋯」を開いて項目を押す。forced は強制モードを入れてから */
    choose: async (name: string, forced = false) => {
      openMenu();
      if (forced) click(forceMode());
      await pressIn(host.querySelector(".nd-head-menu"), name);
    },
    sent: (op: string) => calls.filter((call) => call.name === op).map((call) => call.item),
  };
}
type Shown = ReturnType<typeof show>;

beforeEach(() => {
  // jsdom には無い、送る前に取る排他ロック
  Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name: string, _o: unknown, fn: (lock: unknown) => unknown) => fn({ name }) } });
});
afterEach(unmountAll);

describe("「⋯」のメニュー（#1494・#1496）", () => {
  it("表示・ツール・セッション・削除のまとまりで並ぶ", () => {
    const head = show();
    head.openMenu();
    const groups = [...head.host.querySelectorAll(".nd-menu-group")].map((group) => [group.querySelector(".nd-menu-heading")?.textContent ?? null, ...[...group.querySelectorAll(".nd-menu-name")].map((name) => name.textContent)]);
    expect(groups).toEqual([
      ["表示", "内部の行と思考を表示"],
      ["ツール", "シークレットを渡す", "ターミナルに接続"],
      ["セッション", "再起動", "停止", "強制モード"],
      [null, "削除"],
    ]);
  });

  it("PC がオフラインなら、再起動・停止・削除だけを押せなくして、項目ごとに理由を結び付ける", () => {
    const head = show({}, { machine: { state: "offline" } });
    head.openMenu();
    const items = [...head.host.querySelectorAll("[data-control]")].map((item) => [item.textContent, item.getAttribute("aria-disabled"), head.host.querySelector(`#${CSS.escape(item.getAttribute("aria-describedby") ?? "none")}`)?.textContent ?? null]);
    expect(items).toEqual([["シークレットを渡す", "false", null], ["再起動", "true", "オフライン"], ["停止", "true", "オフライン"], ["削除", "true", "オフライン"]]);
  });

  it.each([
    ["停止", "強制停止", "session_containers.stop"],
    ["再起動", "強制再起動", "session_containers.restart"],
  ])("強制モードを入れると「%s」が「%s」に替わり、確かめずに強制で送る。開き直すと外れている", async (_name, forced, op) => {
    const head = show();
    head.openMenu();
    expect(head.forceMode()!.checked).toBe(false);
    click(head.forceMode());
    expect(head.names()).toEqual(["シークレットを渡す", "強制再起動", "強制停止", "強制削除"]);
    await head.pressIn(head.host.querySelector(".nd-head-menu"), forced);
    expect([head.dialog(), head.sent(op)]).toEqual([null, [{ ...IDS, force: true }]]);
    head.openMenu();
    expect(head.forceMode()!.checked).toBe(false);
  });

  it("止めたセッションと、アカウントのシークレットがすべて渡るミッションのセッションには、シークレットを渡す項目を出さない（#1440）", () => {
    for (const row of [{ state: "stopped" }, { consultation: { theme_id: "thm_1", web: false, push: null } }]) {
      const head = show(row);
      head.openMenu();
      expect(head.names()).not.toContain("シークレットを渡す");
      expect(head.names()).toContain("削除");
    }
  });
});

describe("止める前の支度（#1494）", () => {
  it.each([
    ["settle", "計画と実行を区切りのよい所で止めています"],
    ["handoff", "引継ぎ文書を今の状態に直させています"],
    ["push", "push していないコミットを自分のブランチへ push しています"],
  ])("段階 %s の進みを出し、上限を過ぎるまでは過ぎたと出さない", (step, text) => {
    const head = show({ state: "stopping", step });
    expect(head.textOf("control-prep-step")).toContain(text);
    expect(head.part("control-prep-overdue")).toBeNull();
    head.become({ state: "stopping", step, updated_at: new Date(NOW - 200_000).toISOString() });
    expect(head.textOf("control-prep-overdue")).toContain("上限の時間を過ぎました");
  });

  it.each([
    ["停止", { state: "stopping" }, "強制に切り替える", "session_containers.stop"],
    ["再起動", { state: "stopping", restarting: true }, "再起動のまま強制に切り替える", "session_containers.restart"],
    ["削除", { state: "deleting" }, "強制に切り替える", "session_containers.delete"],
  ])("%sの支度の途中から、確かめずに同じ操作の強制に切り替える", async (_name, row, button, op) => {
    const head = show({ ...row, step: "push" });
    await head.pressIn(head.part("control-prep"), button);
    expect([head.dialog(), head.sent(op)]).toEqual([null, [{ ...IDS, force: true }]]);
  });

  it("停止の支度は取りやめられて再開を送り、削除の支度は取りやめさせない", async () => {
    const head = show({ state: "stopping", step: "push" });
    await head.pressIn(head.part("control-prep"), "停止をキャンセル");
    expect(head.sent("session_containers.resume")).toEqual([IDS]);
    head.become({ state: "deleting", step: "push" });
    expect(head.part("control-prep")!.querySelector('[data-control="cancel"]')).toBeNull();
  });

  it("強制で止めている間は、支度の操作を出さず、進みだけを出す", () => {
    const head = show({ state: "stopping", step: "stop", force: true });
    expect(head.part("control-prep")).toBeNull();
    expect(head.part("control-progress")).not.toBeNull();
  });
});

describe("再起動の途中の停止（#1908）", () => {
  it("押す前に再起動をやめることが分かる名前にし、強制モードを出さず、強制を付けずに送る", async () => {
    const head = show({ state: "stopping", step: "settle", restarting: true });
    head.openMenu();
    expect([head.names(), head.forceMode()]).toEqual([["再起動をキャンセルして停止", "削除"], null]);
    await head.pressIn(head.host.querySelector(".nd-head-menu"), "再起動をキャンセルして停止");
    expect(head.sent("session_containers.stop")).toEqual([IDS]);
  });

  it("やめた後は、止める間も止まった後も、起動しないことを出す。スマートフォンの幅では入力欄の上に出す状態になる", () => {
    const problem = { code: "restart_cancelled", text: "" };
    const head = show({ state: "stopping", step: "settle", problem });
    expect(head.textOf("control-progress")).toContain("再起動をキャンセルして、停止しています");
    expect(head.docked()).toBe(true);
    head.become({ state: "stopped", problem });
    expect(head.textOf("control-problem")).toContain("再起動をキャンセルして停止したため、起動しません");
    expect(head.docked()).toBe(true);
    expect(head.host.querySelector('[data-control="resume"]')).not.toBeNull();
    head.become({});
    expect(head.docked()).toBe(false);
  });
});

describe("削除の確かめ", () => {
  const counts = { changes: 2, commits: 1, stashes: 0, unknown: false };

  it("強制削除は、確かめを通るまで送らず、見せた数を添えて強制で送る（#1494）", async () => {
    const head = show();
    await head.choose("強制削除", true);
    expect(head.dialog()!.textContent).toContain("元に戻せません");
    await head.pressIn(head.dialog(), "キャンセル");
    expect(head.sent("session_containers.delete")).toEqual([]);
    await head.choose("強制削除", true);
    await head.pressIn(head.dialog(), "強制で削除する");
    head.become({ unsaved: counts });
    await head.choose("強制削除", true);
    expect(head.textOf("confirm-unsaved")).toBe("保存していない変更 2 件 ・ push していないコミット 1 件 ・ stash 0 件");
    await head.pressIn(head.dialog(), "変更も含めて強制で削除する");
    expect(head.sent("session_containers.delete")).toEqual([{ ...IDS, force: true }, { ...IDS, confirmed: counts, force: true }]);
  });

  it("確かめを開いた後に数が変わっても、見せた数を送る", async () => {
    const head = show({ unsaved: counts });
    await head.choose("削除");
    head.become({ unsaved: { ...counts, changes: 3 } });
    await head.pressIn(head.dialog(), "変更も含めて削除する");
    expect(head.sent("session_containers.delete")).toEqual([{ ...IDS, confirmed: counts }]);
  });
});

describe("止めた後と始めた後に残す知らせ", () => {
  it("push できなかったブランチを理由と、区切れなかった実行を番号と並べ、済んだものは出さない（#1494）", () => {
    const head = show({ state: "stopped", stop_left: { unpushed: [{ repository: "web", branch: "main", reason: "protected" }, { repository: "web", branch: "feature/login", reason: "rejected" }], runs: [12], sub_runs: [{ repository: "tools", issue: 12 }] } });
    expect([...head.part("control-unpushed")!.querySelectorAll("li")].map((li) => [li.dataset["reason"], li.textContent])).toEqual([["protected", expect.stringContaining("web の main")], ["rejected", expect.stringContaining("web の feature/login")]]);
    expect(head.textOf("control-left-runs")).toContain("#12 ・ tools#12");
    expect([head.part("control-left-queue"), head.part("control-left-handoff")]).toEqual([null, null]);
  });

  it.each([
    ["中断しなかったスーパーバイザー", { queue: true }, "control-left-queue", "スーパーバイザー（ndf supervisor）を中断できませんでした"],
    ["引継ぎ文書を直さなかった会話", { handoff_missed: ["organizer", "butler"] }, "control-left-handoff", "引継ぎ文書を直せなかった会話: organizer ・ butler"],
    ["引継ぎ文書の支度ができなかったこと", { handoff_skipped: "unsupported" }, "control-left-handoff", "引継ぎ文書を直さずに止めました"],
  ])("%sを出す（#1494）", (_name, left, part, text) => {
    expect(show({ state: "stopped", stop_left: { unpushed: [], runs: [], ...left } }).textOf(part)).toContain(text);
  });

  it("共通のイメージで始めたら、理由と組み立ての出力と直し方を出し、用意できて始め直したら消す（#1576）", () => {
    const head = show({ project_image: { code: "build_failed", text: "E: Unable to locate package postgresql-client" } });
    const note = head.part("control-project-image")!;
    for (const text of ["共通のイメージで始めました", "組み立てに失敗しました", ".ndf/session.Dockerfile を直すと"]) expect(note.textContent).toContain(text);
    expect(head.textOf("control-project-image-text")).toBe("E: Unable to locate package postgresql-client");
    head.become({ project_image: { code: "invalid", text: "1: from" } });
    expect(head.textOf("control-project-image")).toContain("守りの決まりに外れています");
    head.become({});
    expect(head.part("control-project-image")).toBeNull();
  });
});

describe("Docker の無いまま始めたセッション（#2837）", () => {
  it("使えないことと理由を 1 回だけ出し、直し方のヘルプへつなぐ。起こせて始め直したら消す", () => {
    const head = show({ docker_problem: "newuidmap: Operation not permitted" });
    expect(document.querySelectorAll('[data-part="control-docker-problem"]')).toHaveLength(1);
    expect(head.textOf("control-docker-problem")).toContain("このセッションでは Docker を使えません");
    expect(head.textOf("control-docker-problem-text")).toBe("newuidmap: Operation not permitted");
    expect(head.part("docker-help")!.getAttribute("href")).toBe("/help/docker-sidecar");
    head.become({});
    expect(head.part("control-docker-problem")).toBeNull();
  });
});

// 現状固定テスト（#3930）
describe("セッションの知らせの並び", () => {
  const all = {
    unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false },
    stop_left: { unpushed: [], runs: [12] },
    project_image: { code: "invalid", text: "" },
    docker_problem: "newuidmap: Operation not permitted",
    handoffs_unregistered: 1,
    refusals: [{ reason: "body_invalid", next: "fix", told_at: new Date(NOW).toISOString() }],
  };
  const partsOf = (head: Shown) => [...head.host.querySelectorAll('[role="status"][data-part^="control-"]')].map((one) => one.getAttribute("data-part"));

  it("重なったものは、決まった順にすべて出し、無くなれば 1 つも残さない", () => {
    const head = show({ state: "paused" });
    head.become({ ...all, state: "paused" }, { sub_problems: [{ repository: "acme/docs", code: "clone_failed", at: new Date(NOW).toISOString() }] });
    expect(partsOf(head)).toEqual(["control-paused", "control-unsaved", "control-left-runs", "control-project-image", "control-docker-problem", "control-unregistered-handoffs", "control-refusals", "control-sub-problems"]);
    head.become({});
    expect(partsOf(head)).toEqual([]);
  });
});

describe("登録の無いリポジトリの引継ぎ文書（#3655）", () => {
  it("写しを残さなかった数と理由と登録の案内を 1 回だけ出し、無くなれば消す", () => {
    const head = show({ handoffs_unregistered: 2 });
    expect(document.querySelectorAll('[data-part="control-unregistered-handoffs"]')).toHaveLength(1);
    const text = head.textOf("control-unregistered-handoffs");
    for (const words of ["登録していないリポジトリ", "2 件", "オーナーに登録を頼んでください", "書き直させる"]) expect(text).toContain(words);
    head.become({});
    expect(head.part("control-unregistered-handoffs")).toBeNull();
  });
});

describe("API が断り、会話へ知らせたこと（#3830）", () => {
  const refused = (reason: string, next: string) => ({ reason, next, told_at: new Date(NOW - 60_000).toISOString() });

  it("理由と次にすることを 1 回ずつ出し、項目が無ければ何も出さない", () => {
    const head = show({ refusals: [refused("repository_unregistered", "register"), refused("body_invalid", "fix")] });
    const rows = [...head.host.querySelectorAll('[data-part="control-refusals"] li')];
    expect(rows.map((row) => row.getAttribute("data-reason"))).toEqual(["repository_unregistered", "body_invalid"]);
    expect(rows[0]!.textContent).toContain("登録するか接続してください");
    expect(rows[1]!.textContent).toContain("内容を直して");
    head.become({});
    expect(head.part("control-refusals")).toBeNull();
  });

  it("フロントが知らない理由のコードは、そのまま出さない", () => {
    const head = show({ refusals: [refused("newer_reason", "none")] });
    expect(head.textOf("control-refusals")).toContain("できることはありません");
    expect(head.textOf("control-refusals")).not.toContain("newer_reason");
  });
});

describe("フロントとの食い違いと PC の途絶えの知らせ（#3991）", () => {
  const at = new Date(NOW - 60_000).toISOString();
  const KINDS = ["offline", "outdated", "request", "talk", "settled_request", "other"];
  const words = {
    ja: { missing: ["PC がつながっていません", "nd ランタイムが古い", "依頼が、フロントに出ていません", "回答の結果が、フロントに出ていません", "済んだ依頼が、フロントに残っています", "今の様子が、フロントに出ていません"], next: "次にすること: ", check: "PC の電源・ネットワーク・nd ランタイムを確認してください", update: "nd ランタイムを更新してください" },
    en: { missing: ["The PC is not connected", "nd runtime on the PC is outdated", "is waiting for you to answer is not shown", "message or answer sent to this session is not shown", "finished request of this session is still listed", "latest state of this session is not shown"], next: "Next: ", check: "check the power, the network, and the nd runtime of the PC", update: "update the nd runtime" },
  };

  it.each(["ja", "en"] as const)("%s で、何が出ていないかと、次にすることを 1 つずつ出す", (locale) => {
    const { host } = render(<SessionFrontNotices notices={KINDS.map((kind) => ({ kind, noticed_at: at })) as never} />, createI18n(locale, "UTC", () => NOW));
    const rows = [...host.querySelectorAll("li")].map((row) => row.textContent ?? "");
    expect(rows).toHaveLength(KINDS.length);
    for (const [index, text] of rows.entries()) {
      expect(text).toContain(words[locale].missing[index]);
      expect(text.split(words[locale].next)).toHaveLength(2);
    }
    expect(rows[0]).toContain(words[locale].check);
    expect(rows[1]).toContain(words[locale].update);
  });

  it("見出しに出し、項目が無くなれば消す", () => {
    const head = show({ front_notices: [{ kind: "request", noticed_at: at }] });
    expect(head.textOf("control-front-notices")).toContain("フロントに出ていません");
    head.become({});
    expect(head.part("control-front-notices")).toBeNull();
  });
});

describe("サブリポジトリを取得か計画へ加えられない理由（#3684）", () => {
  const problem = (repository: string, code: string) => ({ repository, code, at: new Date(NOW).toISOString() });
  const rowsOf = (head: Shown) => [...head.host.querySelectorAll('[data-part="control-sub-problems"] li')];

  it.each(subProblemCode.options)("%s は、どのサブリポジトリのことかと、次にすることを 1 つ添えて出す", (code) => {
    const head = show();
    head.become({}, { sub_problems: [problem("acme/docs", code)] });
    const [row] = rowsOf(head);
    expect(row!.textContent).toContain("acme/docs");
    expect(row!.textContent!.split("次にすること: ")).toHaveLength(2);
  });

  it("直ったサブリポジトリの理由だけを消し、項目の無い前の版の nd ランタイムのキューでは、ほかの表示を変えない", () => {
    const head = show();
    const plain = head.host.innerHTML;
    head.become({}, { sub_problems: [problem("acme/docs", "clone_failed"), problem("acme/api", "join_failed")] });
    expect(rowsOf(head).map((row) => row.getAttribute("data-repository"))).toEqual(["acme/docs", "acme/api"]);
    head.become({}, { sub_problems: [problem("acme/api", "join_failed")] });
    expect(rowsOf(head).map((row) => row.getAttribute("data-repository"))).toEqual(["acme/api"]);
    head.become({}, {});
    expect(head.host.innerHTML).toBe(plain);
  });

  it("止まったセッションでは、止まる前の理由を出さない", () => {
    const head = show();
    head.become({ state: "stopped" }, { sub_problems: [problem("acme/docs", "clone_failed")] });
    expect(rowsOf(head)).toEqual([]);
  });
});

describe("動いているセッションへシークレットを渡す（#1440）", () => {
  const openGive = async (head: Shown) => {
    await head.choose("シークレットを渡す");
    return head.dialog()!;
  };
  const passButton = (dialog: HTMLElement) => [...dialog.querySelectorAll("button")].find((button) => button.textContent === "渡す")!;
  const choices = (dialog: HTMLElement) => [...dialog.querySelectorAll<HTMLInputElement>('[data-part="give-ask"] input')].map((input) => [input.closest("label")!.textContent, input.checked]);

  it("渡したものと値の無いものを除いて並べ、候補が 1 件なら選んでおく。「渡す」を押すまで送らない（#1541）", async () => {
    const head = show({ secret_ids: [GIVEN] });
    const dialog = await openGive(head);
    expect(choices(dialog)).toEqual([["ACME_API_KEY ・ チーム", true]]);
    expect(head.textOf("give-risk")).toContain("すべて読めます");
    expect(head.sent("session_secrets.give")).toEqual([]);
    await head.pressIn(dialog, "渡す");
    expect(head.sent("session_secrets.give")).toEqual([{ ...IDS, secret_ids: [ASKED] }]);
    // 渡すと行の版が上がるが、渡したことは出し続ける
    head.become({ secret_ids: [GIVEN, ASKED], updated_at: new Date(NOW + 1).toISOString() });
    expect(head.host.textContent).toContain("このセッションに渡すシークレットに追加しました");
  });

  it("候補が 2 件以上なら選んでおかず、選ぶまで押せない。渡せるものが無ければそう出す", async () => {
    const two = await openGive(show());
    expect([choices(two).map(([, checked]) => checked), passButton(two).disabled]).toEqual([[false, false], true]);
    const none = show({ secret_ids: [GIVEN, ASKED] });
    const dialog = await openGive(none);
    expect([none.textOf("give-none"), passButton(dialog).disabled]).toEqual([expect.stringContaining("渡せるシークレットがありません"), true]);
  });

  it("仕組みの前に始めたセッションでだけ、1 回の再開が要ることを出し、そこから再起動を始められる（#1494）", async () => {
    const live = show({ live_secrets: true });
    await openGive(live);
    expect(live.part("give-resume")).toBeNull();
    const head = show();
    await openGive(head);
    expect(head.textOf("give-resume")).toContain("1 回再開すると届きます");
    await head.pressIn(head.part("give-resume"), "再起動");
    expect([head.dialog(), head.sent("session_containers.restart")]).toEqual([null, [IDS]]);
  });

  it.each([
    ["見えなくなったプロジェクト", 404, "not_found", "見つからないか、見る権限がありません"],
    ["64 件を超える", 409, "too_many_secrets", "64 件までです"],
  ])("断られたら理由を出す（%s）", async (_name, status, reason, text) => {
    const head = show({ secret_ids: [GIVEN] }, { give: { ok: false, status, reason } });
    await head.pressIn(await openGive(head), "渡す");
    expect(head.host.querySelector('[role="alert"]')?.textContent).toContain(text);
    // API が値を返さなければ、理由の文だけを出す
    expect(capacityTextOf(head.host)).toBeUndefined();
  });

  it("上限で断られ、API が値を返したら、理由の文と一緒に今の値・上限・減らし方を出す", async () => {
    const reply = refusedAtLimit("too_many_secrets", 65, 64);
    const head = show({ secret_ids: [GIVEN] }, { give: reply });
    await head.pressIn(await openGive(head), "渡す");
    expect(head.host.querySelector('[role="alert"]')?.textContent).toContain("64 件までです");
    expect(capacityTextOf(head.host)).toBe(capacityWords(reply.capacity));
  });
});

describe("ndf-home が GitHub で公開に変わったときの知らせ", () => {
  const consultation = { theme_id: "thm_example", web: true, mission: true };
  const list = (isPrivate: boolean) => ({ ok: true, items: [{ project_id: "prj_a", repository: "acme/ndf-home", private: isPrivate }], next_cursor: null });
  const headOf = async (over: Row, reply: unknown) => {
    const { client, calls } = clientOf({ "themes.list": () => reply });
    const { host } = render(<Head client={client as unknown as RouteClient<"R17">} container={containerOf(over)} machine={machineOf()} />);
    await settle();
    return { notices: [...host.querySelectorAll(".nd-local-head > [data-part='exposed']")], calls };
  };

  it("公開に変わったミッションのセッションでは、見出しに 1 行だけ出し、GitHub の設定を開ける", async () => {
    const { notices } = await headOf({ consultation }, list(false));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.textContent).toContain("acme/ndf-home");
    expect(notices[0]?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/ndf-home/settings");
  });

  it.each([
    ["private のまま", list(true)],
    ["読めなかった", { ok: false, status: 409, reason: "documents_unreadable" }],
    ["登録を解除した後", { ok: false, status: 404, reason: "not_found" }],
  ])("%s ときは出さない", async (_name, reply) => {
    expect((await headOf({ consultation }, reply)).notices).toEqual([]);
  });

  it("開発のセッションでは、公開の範囲を読まない", async () => {
    const { notices, calls } = await headOf({}, list(false));
    expect(notices).toEqual([]);
    expect(calls).toEqual([]);
  });
});
