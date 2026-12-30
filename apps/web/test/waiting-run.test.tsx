import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import type { BellItem } from "../src/screens/frame/bell-items.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { ItemWaiting } from "../src/screens/waiting-detail.tsx";
import { ja } from "../src/i18n/messages.generated.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";

// 「承認待ち・問い合わせ」の止まった行の操作（#974）。どの行にも利用者ができる操作があり、続きがまた止まったら、そのことと同じ理由かが分かる

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
  window.localStorage.clear();
});
afterEach(unmountAll);

type Row = Record<string, unknown>;
type ContainerRow = ListRow<"session_containers.list">;
type MachineRow = ListRow<"machines.list">;

const PC = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const PLACE = { machine_id: PC, container_id: SES, session_id: "organizer-1" };
const STOPPED_AT = "2026-01-02T06:00:00.000Z";
const CONTINUED_AT = "2026-01-02T05:00:00.000Z";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };

const reply = (results: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: results as never }, retryAfter: null, date: null, owner: SESSION });
const io: ScreenIo = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
};
const machine = { machine_id: PC, name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [] } as unknown as MachineRow;
const container = (over: Partial<ContainerRow> = {}) =>
  ({ machine_id: PC, session_id: SES, project_id: "prj_a", repository: "acme/web", consultation: null, state: "running", continued_run: null, dismissed_runs: [], dismissed_items: [], ...over }) as unknown as ContainerRow;

const RELEASE_REASON = "本番のブランチを戻す PR が衝突した";
const release = (): BellItem => ({
  kind: "failure",
  key: `failure:${PC}/${SES}/webpatch`,
  title: "webpatch",
  session: "acme-web",
  machine: "acme-pc",
  since: "2026-01-01T09:30:00.000Z",
  to: "/",
  sessionKey: null,
  place: PLACE,
  about: { type: "failure", reason: RELEASE_REASON, run: null, item: { repo: "web", name: "patch", reason: RELEASE_REASON } },
});
const failedRun = (reason: string, stepId = "check"): BellItem => ({
  ...release(),
  key: `failure:${PC}/${SES}/web#12`,
  title: "web#12 一覧の並び順を直す",
  since: STOPPED_AT,
  about: { type: "failure", reason, run: { issue: 12, updatedAt: STOPPED_AT, step: "検査する", stepId, reason }, item: null },
});

function screen(item: BellItem, over: Partial<ContainerRow> = {}, refused: Record<string, unknown> = {}) {
  const calls: { name: string; item: Row }[] = [];
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      if (Object.hasOwn(refused, name)) return reply([refused[name]]);
      return reply([{ ok: true, item: name === "local_inputs.create" ? { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e763" } : { session_id: SES, state: "running" } }]);
    },
  } as unknown as RouteClient<"R16">;
  let dismissed = 0;
  const view = render(
    <SessionFeedContext value={{ ...NO_FEED, kind: "ready", machines: [machine], containers: [container(over)], projects: [{ project_id: "prj_a", team_id: "team_a" }] as never }}>
      <ItemWaiting client={client} io={io} item={item} asked={[]} onSent={() => {}} onDismissed={() => dismissed++} onAnswered={() => {}} />
    </SessionFeedContext>,
  );
  return { ...view, calls: (name: string) => calls.filter((c) => c.name === name).map((c) => c.item), dismissed: () => dismissed };
}

async function until(check: () => void): Promise<void> {
  for (let i = 0; i < 50; i++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    try {
      check();
      return;
    } catch {
      // まだ終わっていない
    }
  }
  check();
}

const variantOf = (button: HTMLButtonElement | undefined) => button?.getAttribute("data-variant");

describe("リリースの失敗（実行の無い項目）", () => {
  it("「会話に対処を頼む」を主のボタンに置き、押すと失敗の理由を添えた依頼がその会話に届く", async () => {
    const { host, calls } = screen(release());
    const ask = buttonNamed(host, "会話に対処を頼む");
    expect(variantOf(ask)).toBe("primary");
    click(ask);
    // 端末のデータを使えない作り物なので、前に押したかを確かめられず、送るかを聞く
    await until(() => expect(host.querySelector("dialog")).not.toBeNull());
    click(buttonNamed(host.querySelector("dialog")!, "送る"));
    await until(() => expect(calls("local_inputs.create")).toHaveLength(1));
    const [sent] = calls("local_inputs.create");
    // 決まった文は人が書いた文ではないので、出所を付けて送る（#1085）
    expect(sent).toMatchObject({ machine_id: PC, container_id: SES, session_id: "organizer-1", question_id: null, origin: "ask_conversation" });
    expect((sent!["answers"] as string[])[0]).toContain("webpatch");
    expect((sent!["answers"] as string[])[0]).toContain(RELEASE_REASON);
    // 記録のあるリポジトリが分からなければ、セッションのリポジトリだと書く（#1307）
    expect((sent!["answers"] as string[])[0]).toContain("記録: このセッションのリポジトリ の ndf run --status");
    await until(() => expect(host.textContent).toContain("会話に対処を頼みました"));
  });

  it("「対処済みにする」を押すと、項目と見せた理由を送り、一覧から外す", async () => {
    const { host, calls, dismissed } = screen(release());
    click(buttonNamed(host, "対処済みにする"));
    await until(() => expect(dismissed()).toBe(1));
    expect(calls("session_queue_items.dismiss")).toEqual([expect.objectContaining({ machine_id: PC, session_id: SES, repo: "web", name: "patch", reason: RELEASE_REASON })]);
  });

  it("「対処済みにする」が断られたら、一覧から外さず、見せた後に理由が変わったか消えたので対処済みにしなかったことと、押し直し方を出す（#1042）", async () => {
    const { host, calls, dismissed } = screen(release(), {}, { "session_queue_items.dismiss": { ok: false, status: 409, reason: "state_mismatch" } });
    click(buttonNamed(host, "対処済みにする"));
    await until(() => expect(host.querySelector('[role="alert"]')?.textContent).toBe(ja.screens.approvals.detail.markDoneChanged));
    expect(calls("session_queue_items.dismiss")).toHaveLength(1);
    expect(dismissed()).toBe(0);
  });

  it("止まった時刻を日時で出し、古い失敗だと分かる", () => {
    const { host } = screen(release());
    expect(host.querySelector('[data-part="stopped-at"]')?.textContent).toContain("止まった時刻");
    expect(host.querySelector('[data-part="stopped-at"] time')?.getAttribute("datetime")).toBe("2026-01-01T09:30:00.000Z");
  });

  it("操作の無い項目は無い。セッションのリポジトリでない実行にも、会話に対処を頼むを置く", () => {
    const outside = { ...release(), about: { type: "failure", reason: null, run: null, item: null } } as BellItem;
    const { host } = screen(outside);
    expect(buttonNamed(host, "会話に対処を頼む")).toBeDefined();
    expect(JSON.stringify(ja)).not.toContain("この一覧からは操作できません");
  });
});

describe("続きから実行した後にまた止まった実行", () => {
  it("続きから実行したがまた止まったことと、その時刻を出す。違う理由なら、続きから実行を主のボタンのままにする", () => {
    const continued = { issue: 12, run_updated_at: CONTINUED_AT, run_step: "build", run_reason: "型の検査が落ちた", state: "started", problem: null, at: CONTINUED_AT } as const;
    const { host } = screen(failedRun("テストが落ちた"), { continued_run: continued });
    const again = host.querySelector('[data-part="stopped-again"]');
    expect(again?.textContent).toContain("続きから実行しましたが、また止まりました");
    expect(again?.querySelector("time")?.getAttribute("datetime")).toBe(STOPPED_AT);
    expect(again?.textContent).not.toContain("原因が残っています");
    expect(variantOf(buttonNamed(host, "続きから実行"))).toBe("primary");
    expect(variantOf(buttonNamed(host, "会話に対処を頼む"))).toBe("normal");
  });

  it("前と同じ工程・同じ理由で止まったら、原因が残っていると出し、会話に対処を頼むを主のボタンにする。続きから実行も押せる", () => {
    const continued = { issue: 12, run_updated_at: CONTINUED_AT, run_step: "check", run_reason: "gitleaks が無い", state: "started", problem: null, at: CONTINUED_AT } as const;
    const { host } = screen(failedRun("gitleaks が無い"), { continued_run: continued });
    expect(host.querySelector('[data-part="stopped-again"]')?.textContent).toContain("原因が残っています");
    expect(variantOf(buttonNamed(host, "会話に対処を頼む"))).toBe("primary");
    const go = buttonNamed(host, "続きから実行");
    expect(variantOf(go)).toBe("normal");
    expect(go?.disabled).toBe(false);
  });

  it("続きをまだ押していない実行と、押した止まりのままの実行には、また止まったと出さない", () => {
    expect(screen(failedRun("テストが落ちた")).host.querySelector('[data-part="stopped-again"]')).toBeNull();
    const pressed = { issue: 12, run_updated_at: STOPPED_AT, run_step: "check", run_reason: "テストが落ちた", state: "failed", problem: { code: "run_not_started", text: "" }, at: STOPPED_AT } as const;
    expect(screen(failedRun("テストが落ちた"), { continued_run: pressed }).host.querySelector('[data-part="stopped-again"]')).toBeNull();
  });
});

// 続きの指示の様子の現状固定（RunWaiting の判定を関数へ取り出す前に置く）
describe("続きから実行の指示の様子（現状固定）", () => {
  type Continued = NonNullable<ContainerRow["continued_run"]>;
  const pressedAt = (state: Continued["state"], agoMs: number, problem: Continued["problem"] = null): Continued => ({
    issue: 12,
    run_updated_at: STOPPED_AT,
    run_step: "check",
    run_reason: "テストが落ちた",
    state,
    problem,
    at: new Date(NOW - agoMs).toISOString(),
  });
  const continueButton = (host: HTMLElement) => [...host.querySelectorAll("button")].find((b) => b.textContent === "続きから実行");

  it("PC で始めている間は、そのことを出し、続きから実行を出さない", () => {
    const { host } = screen(failedRun("テストが落ちた"), { continued_run: pressedAt("starting", 10 * 60_000) });
    expect(host.textContent).toContain(ja.screens.approvals.detail.continued.starting);
    expect(continueButton(host)).toBeUndefined();
  });

  it("始めてから 3 分の間は、始めたことを出して続きから実行を出さず、3 分を過ぎたら続きから実行を出す", () => {
    const recent = screen(failedRun("テストが落ちた"), { continued_run: pressedAt("started", 2 * 60_000) }).host;
    expect(recent.textContent).toContain(ja.screens.approvals.detail.continued.started);
    expect(continueButton(recent)).toBeUndefined();
    const old = screen(failedRun("テストが落ちた"), { continued_run: pressedAt("started", 4 * 60_000) }).host;
    expect(old.textContent).not.toContain(ja.screens.approvals.detail.continued.started);
    expect(continueButton(old)?.disabled).toBe(false);
  });

  it("始められなかった指示は、理由と本文を知らせ、続きから実行を出す", () => {
    const { host } = screen(failedRun("テストが落ちた"), { continued_run: pressedAt("failed", 60_000, { code: "run_not_started", text: "fatal: acme" }) });
    const alert = host.querySelector('[data-part="continue-problem"]');
    expect(alert?.querySelector("pre")?.textContent).toBe("fatal: acme");
    expect(continueButton(host)?.disabled).toBe(false);
  });

  it("指示したときの工程を残さない前の版の指示では、また止まったと出しても、原因が残っているとは出さない", () => {
    const legacy = { issue: 12, run_updated_at: CONTINUED_AT, run_reason: "テストが落ちた", state: "started", problem: null, at: CONTINUED_AT } as const;
    const { host } = screen(failedRun("テストが落ちた"), { continued_run: legacy });
    expect(host.querySelector('[data-part="stopped-again"]')?.textContent).not.toContain("原因が残っています");
    expect(variantOf(buttonNamed(host, "続きから実行"))).toBe("primary");
  });

  it("別の実行の指示は、この実行の様子に使わない", () => {
    const other = { ...pressedAt("starting", 0), issue: 13 };
    const { host } = screen(failedRun("テストが落ちた"), { continued_run: other });
    expect(host.textContent).not.toContain(ja.screens.approvals.detail.continued.starting);
    expect(host.querySelector('[data-part="stopped-again"]')).toBeNull();
    expect(continueButton(host)?.disabled).toBe(false);
  });

  it("セッションが止まっていれば、先に再開するよう出し、続きから実行の代わりに再開を出す", () => {
    const { host } = screen(failedRun("テストが落ちた"), { state: "stopped" });
    expect(host.textContent).toContain(ja.screens.approvals.detail.resumeFirst);
    expect(variantOf(buttonNamed(host, "再開"))).toBe("primary");
    expect(continueButton(host)).toBeUndefined();
  });
});

describe("止まった行の詳細", () => {
  const WITH_RUN = { reason: null, run: { issue: 12, updatedAt: STOPPED_AT, step: null, stepId: null, reason: null }, item: null };

  it("「一覧から削除」を押すと、見せた止まりの更新時刻を添えて送り、一覧から外す（#865）", async () => {
    const { host, calls, dismissed } = screen(failedRun("テストが落ちた"));
    click(buttonNamed(host, "一覧から削除"));
    await until(() => expect(dismissed()).toBe(1));
    expect(calls("session_runs.dismiss")).toEqual([expect.objectContaining({ machine_id: PC, session_id: SES, issue: 12, updated_at: STOPPED_AT })]);
  });

  it("「続きから実行」を押すと、見せた止まりの更新時刻を添えて 1 回だけ送る（#865）", async () => {
    const { host, calls } = screen(failedRun("テストが落ちた"));
    click(buttonNamed(host, "続きから実行"));
    await until(() => expect(calls("session_runs.continue")).toHaveLength(1));
    expect(calls("session_runs.continue")).toEqual([expect.objectContaining({ machine_id: PC, session_id: SES, issue: 12, updated_at: STOPPED_AT })]);
  });

  it("再開で続きを始められなかった中断は、そのことと理由を出し、続きから実行できる（#932）", () => {
    const { host } = screen({ ...failedRun(""), kind: "interrupted", about: { type: "interrupted", cause: "stop", continueProblem: "tmux: command not found", ...WITH_RUN } });
    const problem = host.querySelector('[data-part="resume-problem"]');
    expect(problem?.textContent).toContain("続きを始められませんでした");
    expect(problem?.querySelector("pre")?.textContent).toBe("tmux: command not found");
    expect(buttonNamed(host, "続きから実行")?.disabled).toBe(false);
  });

  it("PC の接続が長く切れていて捌けなかった失敗は、そのことを出し、頼んでいなければ経過を出さない（#3606）", () => {
    const item = failedRun("公開できない");
    const { host } = screen({ ...item, about: { ...item.about, escalated: { why: "公開できない", todo: "続きから実行する", unhandled: [], disconnected: true } } as BellItem["about"] });
    expect(host.querySelector('[data-part="escalated-unhandled"]')?.textContent).toContain("PC の接続");
    expect(host.querySelector('[data-part="escalated-history"]')).toBeNull();
  });

  it("人へ回した失敗は、人がすることと理由を出す（#1507）", () => {
    const item = failedRun("公開できない");
    const { host } = screen({ ...item, about: { ...item.about, escalated: { why: "公開の権限が無い", todo: "レジストリで権限を付ける" } } as BellItem["about"] });
    expect(host.querySelector('[data-part="escalated-todo"]')?.textContent).toBe("レジストリで権限を付ける");
    expect(host.querySelector('[data-part="escalated-why"]')?.textContent).toBe("公開の権限が無い");
    expect(host.querySelector('[data-part="escalated-unhandled"]')).toBeNull();
  });

  it("捌く会話が無いセッションは、人がすること・理由・件数と、止まっていれば再開を出す（#1656）", () => {
    const item: BellItem = { ...release(), kind: "resume", about: { type: "resume", count: 3, machineId: PC, containerId: SES } };
    const stopped = screen(item, { state: "stopped" }).host;
    const text = (part: string) => stopped.querySelector(`[data-part="${part}"]`)?.textContent;
    expect(text("resume-todo")).toBe(ja.screens.approvals.detail.resume.todo);
    expect(text("resume-why")).toBe(ja.screens.approvals.detail.resume.why);
    expect(text("resume-count")).toBe("捌かれていない失敗: 3 件");
    expect(buttonNamed(stopped, "再開")?.disabled).toBe(false);
    expect(buttonNamed(screen(item).host, "再開")).toBeUndefined();
  });
});
