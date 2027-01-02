// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { ControlButtons, controlBlock, ControlNotices, prepOf, useSessionControl } from "../src/screens/local/session-control.tsx";
import { useResume } from "../src/screens/local/session-secrets.tsx";
import { act } from "react";
import { stopOf } from "./support/machine-stop.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// セッションの停止・再開・削除（#667）。指示を送ってからの流れは、停止と再開を e2e（session-control.spec.ts）、ほかを session-app.test.tsx で確かめる

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const TEAM = "team_a";
const machine = (over: Record<string, unknown> = {}) =>
  ({ machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], ...over }) as unknown as MachineRow;
const container = (over: Record<string, unknown> = {}) =>
  ({ machine_id: "mch_1", session_id: "ses_1", project_id: "prj_a", repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, consultation: null, ...over }) as unknown as ContainerRow;

function Probe({ held, at, online, claudeEnded = false }: { held: ContainerRow; at: MachineRow | null; online: boolean; claudeEnded?: boolean }) {
  const client = { call: vi.fn() } as unknown as RouteClient<"R17">;
  const control = useSessionControl({ client, io: { online: () => online, device: null, clock: { epochMs: () => Date.parse("2026-01-03T00:00:00.000Z") } } as unknown as ScreenIo, container: held, machine: at, teamId: TEAM, returnTo: "/", reload: () => {}, claudeEnded });
  return control === null ? null : (
    <>
      <ControlButtons control={control} only={["restart", "stop", "resume", "delete"]} />
      <ControlNotices control={control} />
    </>
  );
}
type Given = Pick<Parameters<ReturnType<typeof useResume>["press"]>[0], "secret_ids" | "clouds">;
function ResumeProbe({ client, send, consultation, given = {} }: { client: Parameters<typeof useResume>[0]; send: () => void; consultation: object | null; given?: Given }) {
  const resume = useResume(client, send);
  return (
    <>
      <button onClick={() => resume.press({ project_id: "prj_a", repository: "acme/web", consultation, ...given })} />
      {resume.dialog}
    </>
  );
}
const show = (held: ContainerRow, at: MachineRow | null = machine(), online = true) => render(<Probe held={held} at={at} online={online} />).host;
const buttons = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>("[data-control]")].map((b) => [b.dataset["control"], b.disabled]);
const reason = (host: HTMLElement) => host.querySelector('[data-part="control-block"]')?.textContent ?? null;

afterEach(unmountAll);

describe("PC の状態で再開を押せないときの次の一手（#3656）", () => {
  it.each([
    ["つながっていない", { state: "offline" }, "offline", "environment"],
    ["版が古い", { runtime_outdated: true }, "outdated", "environment"],
    ["Docker を使えない", { containers: "docker_unavailable" }, "dockerUnavailable", "environment"],
  ])("%s PC では、理由の横に直すページを開くリンクを出す", (_name, over, block, item) => {
    const host = show(container({ state: "stopped" }), machine(over));
    expect(reason(host)).not.toBeNull();
    expect(host.querySelector(`[data-machine-fix="${block}"]`)?.getAttribute("href")).toBe(`/me/machines?machine=mch_1&item=${item}`);
  });

  it("押せるときと、この端末がオフラインのときは出さない", () => {
    for (const host of [show(container({ state: "stopped" })), show(container({ state: "stopped" }), machine({ state: "offline" }), false)]) expect(host.querySelector("[data-machine-fix]")).toBeNull();
  });
});

describe("停止・再開・削除のボタン", () => {
  it("動いているものには停止と削除、止まったものと失敗したものには再開と削除を出し、途中のものには進みだけを出す", () => {
    expect(buttons(show(container()))).toEqual([["restart", false], ["stop", false], ["delete", false]]);
    for (const state of ["stopped", "failed"]) expect(buttons(show(container({ state })))).toEqual([["resume", false], ["delete", false]]);
    // 移動済みの行には操作を出さない（#2247）
    expect(buttons(show(container({ state: "moved" })))).toEqual([]);
    const stopping = show(container({ state: "stopping" }));
    expect(buttons(stopping)).toEqual([]);
    expect(stopping.querySelector('[data-part="control-progress"]')!.textContent).toContain("最長 120 秒");
    // 再起動の途中は、再起動の進みを出し、停止と削除で再開を取りやめられる（#1494）
    const restarting = show(container({ state: "stopping", restarting: true }));
    expect(buttons(restarting)).toEqual([["stop", false], ["delete", false]]);
    expect(restarting.querySelector('[data-part="control-progress"]')!.textContent).toContain("再起動しています");
    // 再起動の停止の後に再開を断られたら、停止中のまま理由を出す
    const refused = show(container({ state: "stopped", problem: { code: "resume_refused", text: "team_not_enabled" } }));
    expect(refused.querySelector('[data-part="control-problem"]')!.textContent).toMatch(/再開できませんでした.*チームがオフです/u);
  });

  describe("ストレージの上限で始められなかったとき（#4265）", () => {
    const noticeOf = (over: object) => {
      const host = show(container({ state: "failed", problem: { code: "storage_reserving", text: "", ...over } }));
      return { notice: host.querySelector<HTMLElement>('[data-part="control-problem"]')!, buttons: buttons(host) };
    };
    it.each([
      [true, "自動で続けます", "もう一度"],
      [false, "「再開」を押すと、始められます", "自動で"],
    ])("空くのを待つ間は、失敗でなく待ちとして出し、「再開」を押せる（自動で続く: %s）", (resumes, next, other) => {
      const shown = noticeOf({ waiting: { resumes } });
      expect(shown.notice.getAttribute("role")).toBe("status");
      expect(shown.notice.textContent).toContain("頼んだものは残っています");
      expect(shown.notice.textContent).toContain(next);
      expect(shown.notice.textContent).not.toContain(other);
      expect(shown.buttons).toContainEqual(["resume", false]);
    });
    it("待っても通らないときは、今の値・上限・減らし方を出し、待てば始められるとは書かない", () => {
      const { notice } = noticeOf({ capacity: { now: 95, limit: 90, unit: "GB", reduce: "remove" } });
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toMatch(/待っても、このままでは始められません.*今の値: 95.*上限: 90.*使わないものを削除/u);
    });
    it("どちらの欄も無い行では、理由だけを失敗として出す", () => {
      const { notice } = noticeOf({});
      expect([notice.getAttribute("role"), notice.textContent]).toEqual(["alert", "PC のディスクの空き容量を確保しているため、コンテナを起動しませんでした。確保が終わってから、やり直してください"]);
    });
  });

  it("壊れたリポジトリの名前を理由の下に出し、載せきれなかったら、残りの数と全部を見る方法を出す（#4047）", () => {
    const notice = (over: object) => show(container({ state: "stopped", problem: { code: "repository_broken", text: "web\nweb/tools", ...over } })).querySelector('[data-part="control-problem"]')!;
    const cut = notice({ repositories_remaining: 1200 });
    expect(cut.querySelector('[data-part="control-broken-repositories"]')!.textContent).toBe("web\nweb/tools");
    expect(cut.querySelector('[data-part="remaining"]')!.textContent).toMatch(/ほかに 1,200 件.*「再開」.*find \/work .*git --git-dir=\{\} fsck/);
    const whole = notice({});
    expect(whole.querySelector('[data-part="control-broken-repositories"]')!.textContent).toBe("web\nweb/tools");
    expect(whole.querySelector('[data-part="remaining"]')).toBeNull();
  });

  it("コンテナは動いていても Claude Code だけが終わったセッションには、「再開」を出す（#3634）", () => {
    const { host } = render(<Probe held={container()} at={machine()} online claudeEnded />);
    expect(buttons(host)).toEqual([["resume", false], ["stop", false], ["delete", false]]);
  });

  it("再起動の途中に PC の nd ランタイムから連絡が無ければ、つながるのを待っていることを出し、上限を過ぎたとは出さない（#1908）", () => {
    const held = container({ state: "stopping", step: "settle", restarting: true, updated_at: "2026-01-02T23:00:00.000Z" });
    const part = (host: HTMLElement, name: string) => host.querySelector(`[data-part="${name}"]`);
    const away = show(held, machine({ state: "offline" }));
    expect(part(away, "control-unreachable")!.textContent).toContain("連絡がない");
    expect(part(away, "control-prep-overdue")).toBeNull();
    expect(away.querySelector<HTMLButtonElement>('[data-control="force-now"]')!.disabled).toBe(false);
    const here = show(held);
    expect(part(here, "control-unreachable")).toBeNull();
    expect(part(here, "control-prep-overdue")).not.toBeNull();
    // 途中でなければ、待っているとは出さない
    expect(part(show(container(), machine({ state: "offline" })), "control-unreachable")).toBeNull();
  });

  it("止めるのに失敗したものには、再開でなく停止と削除を出し、理由の下にもう一度止めるボタンを添える（#1602）", () => {
    const problem = { code: "stop_failed", text: "docker stop" };
    const failed = show(container({ state: "failed", step: "stop", problem }));
    expect(buttons(failed)).toEqual([["stop", false], ["delete", false], ["stop", false]]);
    const notice = failed.querySelector('[data-part="control-problem"]')!;
    expect(notice.textContent).toContain("コンテナを停止できませんでした");
    expect(notice.querySelector('[data-control="stop"]')).not.toBeNull();
    // ハートビートで動いている扱いに戻った後も、理由と、もう一度止めるボタンを残す
    const recovered = show(container({ state: "running", problem }));
    expect(recovered.querySelector('[data-part="control-problem"] [data-control="stop"]')).not.toBeNull();
    expect(show(container()).querySelector('[data-part="control-problem"]')).toBeNull();
  });

  it("つながらないときと、マシンが止まっているときは押せず、理由を出す", () => {
    const stopped = container({ state: "stopped" });
    const offline = show(stopped, machine(), false);
    expect([buttons(offline), reason(offline)]).toEqual([[["resume", true], ["delete", true]], "オンラインになると使えます"]);
    const down = show(stopped, machine({ state: "offline" }));
    expect([buttons(down), reason(down)]).toEqual([[["resume", true], ["delete", true]], "オフライン"]);
    const paused = show(container(), machine({ paused: true }));
    expect([buttons(paused), reason(paused)]).toEqual([[["restart", true], ["stop", true], ["delete", true]], "一時停止しています"]);
    expect(reason(show(container(), null))).toBe("オフライン");
  });

  it("チームでの使用がオフでも、停止と削除はできる", () => {
    const at = { online: true, machine: machine({ enabled_team_ids: ["team_b"] }), teamId: TEAM };
    expect((["stop", "resume", "delete"] as const).map((kind) => controlBlock(kind, at))).toEqual([null, "local.start.block.teamOff", null]);
  });

  it.each([
    ["ふつうのセッションは、渡るシークレットとクラウドを読んでから再開する", null, [["session_secrets.list", "session_clouds.list"], 0]],
    ["ミッションのセッションは、アカウントのシークレットがすべて渡り選ぶものが無いので、読まずに再開する（#2413）", {}, [[], 1]],
  ])("再開: %s", (_name, consultation, expected) => {
    const call = vi.fn((_name: string) => new Promise<never>(() => {}));
    const send = vi.fn();
    const { host } = render(<ResumeProbe client={{ call }} send={send} consultation={consultation} />);
    click(host.querySelector("button"));
    expect([call.mock.calls.map(([name]) => name), send.mock.calls.length]).toEqual(expected);
  });

  it("再開: 証明を渡せるクラウドがあれば確かめを出し、いつも渡すものと選んだものだけを送る", async () => {
    const items = (name: string) => (name === "session_clouds.list" ? [{ cloud: "aws", delivery: "always" }, { cloud: "gcp", delivery: "ask" }] : []);
    const call = vi.fn(async (name: string) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items: items(name), next_cursor: null }] } }));
    const send = vi.fn();
    const { host } = render(<ResumeProbe client={{ call } as never} send={send} consultation={null} />);
    await act(async () => click(host.querySelector("button")));
    expect(document.querySelector('[data-part="clouds-given"]')?.textContent).toBe("AWS");
    click([...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((b) => b.textContent === "再開"));
    expect(send.mock.calls).toEqual([[{ clouds: ["aws"] }]]);
  });

  it.each([
    ["いつも渡すものだけ", [{ secret_id: "sec_1", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true }], [{ cloud: "aws", delivery: "always" }], [{ secret_ids: ["sec_1"], clouds: ["aws"] }]],
    ["選ぶものに値が無い", [{ secret_id: "sec_2", holder: "team", name: "ACME_API_KEY", kind: "env", delivery: "ask", has_value: false }], [], [{ secret_ids: [] }]],
    ["当たるものが無い", [], [], [{}]],
  ])("再開: 選ぶもの（開始時に選んだ回だけ渡すもの）が無ければ、ダイアログを出さずに送る（%s。#1539）", async (_name, secrets, clouds, expected) => {
    const call = vi.fn(async (name: string) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items: name === "session_clouds.list" ? clouds : secrets, next_cursor: null }] } }));
    const send = vi.fn();
    const { host } = render(<ResumeProbe client={{ call } as never} send={send} consultation={null} />);
    await act(async () => click(host.querySelector("button")));
    expect([document.querySelector("dialog"), send.mock.calls]).toEqual([null, [expected]]);
  });

  // 前に渡したもの（行の secret_ids と clouds）だけを選んでおき、一覧に無いか値の無いものは送らない（#2229）
  const ask = (secret_id: string, name: string, has_value = true) => ({ secret_id, holder: "team", name, kind: "env", delivery: "ask", has_value });
  it.each<[string, Given, string[], object]>([
    ["前に渡したシークレット", { secret_ids: ["sec_1"] }, ["ACME_API_KEY ・ チーム"], { secret_ids: ["sec_1"], clouds: [] }],
    ["前に渡したクラウドの証明", { clouds: ["gcp"] }, ["Google Cloud"], { secret_ids: [], clouds: ["gcp"] }],
    ["消えたか、ほかの置き場が優先するようになったシークレット", { secret_ids: ["sec_gone", "sec_1"] }, ["ACME_API_KEY ・ チーム"], { secret_ids: ["sec_1"], clouds: [] }],
    ["値が無くなったシークレット", { secret_ids: ["sec_3"] }, [], { secret_ids: [], clouds: [] }],
    ["何も渡していない", {}, [], { secret_ids: [], clouds: [] }],
  ])("再開: 前に渡したものだけを選んでおく（%s）", async (_name, given, checked, expected) => {
    const secrets = [ask("sec_1", "ACME_API_KEY"), ask("sec_2", "ACME_OTHER"), ask("sec_3", "ACME_EMPTY", false)];
    const clouds = [{ cloud: "aws", delivery: "ask" }, { cloud: "gcp", delivery: "ask" }];
    const call = vi.fn(async (name: string) => ({ kind: "response", result: { ok: true, results: [{ ok: true, items: name === "session_clouds.list" ? clouds : secrets, next_cursor: null }] } }));
    const send = vi.fn();
    const { host } = render(<ResumeProbe client={{ call } as never} send={send} consultation={null} given={given} />);
    await act(async () => click(host.querySelector("button")));
    expect([...document.querySelectorAll<HTMLInputElement>("dialog input:checked")].map((input) => input.closest("label")!.textContent)).toEqual(checked);
    expect(send).not.toHaveBeenCalled();
    click([...document.querySelectorAll<HTMLButtonElement>("dialog button")].find((b) => b.textContent === "再開"));
    expect(send.mock.calls).toEqual([[expected]]);
  });

  // 現状固定: 渡るものを読んでいる間に部品を外したら、読み終えても送らない（#1503 のリファクタリングの前に置く）
  it("再開: 渡るものを読み終える前に外した部品からは送らない", async () => {
    const answers: ((value: unknown) => void)[] = [];
    const call = vi.fn(() => new Promise((resolve) => answers.push(resolve)));
    const send = vi.fn();
    const { host } = render(<ResumeProbe client={{ call } as never} send={send} consultation={null} />);
    click(host.querySelector("button"));
    unmountAll();
    await act(async () => answers.forEach((answer) => answer({ kind: "response", result: { ok: true, results: [{ ok: true, items: [], next_cursor: null }] } })));
    expect([answers.length, send.mock.calls]).toEqual([2, []]);
  });

  it("休ませた PC では、再開だけを止めて戻し方を出し、削除は受ける（#1924）", () => {
    const rested = show(container({ state: "stopped" }), machine({ stop: stopOf() }));
    expect(buttons(rested)).toEqual([["resume", true], ["delete", false]]);
    expect(reason(rested)).toContain("「所有PC」の「戻す」");
    expect(reason(rested)).toContain("node nd-runtime.mjs start");
    // 再起動も断る。止める・削除する指示は届く
    expect(buttons(show(container(), machine({ stop: stopOf({ mark: { phase: "stopping" } }) })))).toEqual([["restart", true], ["stop", false], ["delete", false]]);
    // オフラインでも、連絡が無いことを異常として出さない
    const away = show(container({ state: "stopping", step: "settle" }), machine({ state: "offline", stop: stopOf() }));
    expect(away.querySelector('[data-part="control-unreachable"]')).toBeNull();
  });

  it("停止と再起動は確かめずに送り（#1494）、未保存の変更があるものの削除では数を示す", () => {
    for (const kind of ["stop", "restart"]) {
      const running = show(container());
      click(running.querySelector(`[data-control="${kind}"]`));
      expect(running.querySelector("dialog")).toBeNull();
    }
    const kept = show(container({ state: "stopped", unsaved: { changes: 2, commits: 1, stashes: 0, unknown: false } }));
    const counts = "保存していない変更 2 件 ・ push していないコミット 1 件 ・ stash 0 件";
    expect(kept.querySelector('[data-part="control-unsaved"]')!.textContent).toContain(counts);
    click(kept.querySelector('[data-control="delete"]'));
    expect(kept.querySelector('[data-part="confirm-unsaved"]')!.textContent).toBe(counts);
    // 数えられなかったときは、0 件と見せない
    const unknown = show(container({ state: "stopped", unsaved: { changes: 0, commits: 0, stashes: 0, unknown: true } }));
    expect(unknown.querySelector('[data-part="control-unsaved"]')!.textContent).not.toContain("0 件");
  });
});

describe("止める前の支度の進み（#1494）", () => {
  const NOW = Date.parse("2026-01-03T00:00:00.000Z");
  const at = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();

  it("止める途中と削除の途中だけ、支度の段階を返し、段階の上限（区切り 150 秒・引継ぎ 150 秒・push 60 秒）を過ぎたかを見る", () => {
    expect(prepOf(container({ state: "stopping", step: "settle", updated_at: at(149) }), NOW)).toEqual({ step: "settle", overdue: false });
    expect(prepOf(container({ state: "stopping", step: "settle", updated_at: at(151) }), NOW)).toEqual({ step: "settle", overdue: true });
    expect(prepOf(container({ state: "deleting", step: "push", updated_at: at(61) }), NOW)).toEqual({ step: "push", overdue: true });
    expect(prepOf(container({ state: "stopping", step: "handoff", updated_at: at(149) }), NOW)).toEqual({ step: "handoff", overdue: false });
    expect(prepOf(container({ state: "stopping", step: "handoff", updated_at: at(151) }), NOW)).toEqual({ step: "handoff", overdue: true });
    // 止める段階には上限を置かない（nd ランタイムが打ち切る）
    expect(prepOf(container({ state: "stopping", step: "stop", updated_at: at(9999) }), NOW)).toEqual({ step: "stop", overdue: false });
  });

  it("強制で止めている途中と、支度の外（動いている・準備の段階）は null", () => {
    expect(prepOf(container({ state: "stopping", step: "settle", force: true, updated_at: at(0) }), NOW)).toBeNull();
    expect(prepOf(container({ state: "running", step: null, updated_at: at(0) }), NOW)).toBeNull();
    expect(prepOf(container({ state: "resuming", step: "image", updated_at: at(0) }), NOW)).toBeNull();
  });
});
