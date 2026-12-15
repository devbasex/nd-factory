// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { ControlButtons, controlBlock, ControlNotices, useSessionControl } from "../src/screens/local/session-control.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

// セッションの停止・再開・削除（#667）。指示を送ってからの流れは e2e（session-control.spec.ts）で確かめる

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const TEAM = "team_a";
const machine = (over: Record<string, unknown> = {}) =>
  ({ machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, runtime_outdated: false, containers: "ready", enabled_team_ids: null, places: [], ...over }) as unknown as MachineRow;
const container = (over: Record<string, unknown> = {}) =>
  ({ machine_id: "mch_1", session_id: "ses_1", project_id: "prj_a", repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, ...over }) as unknown as ContainerRow;

function Probe({ held, at, online }: { held: ContainerRow; at: MachineRow | null; online: boolean }) {
  const client = { call: vi.fn() } as unknown as RouteClient<"R17">;
  const control = useSessionControl({ client, io: { online: () => online, device: null } as unknown as ScreenIo, container: held, machine: at, teamId: TEAM, returnTo: "/", reload: () => {} });
  return control === null ? null : (
    <>
      <ControlButtons control={control} only={["stop", "resume", "delete"]} />
      <ControlNotices control={control} />
    </>
  );
}
const show = (held: ContainerRow, at: MachineRow | null = machine(), online = true) => render(<Probe held={held} at={at} online={online} />).host;
const buttons = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>("[data-control]")].map((b) => [b.dataset["control"], b.disabled]);
const reason = (host: HTMLElement) => host.querySelector('[data-part="control-block"]')?.textContent ?? null;

afterEach(unmountAll);

describe("停止・再開・削除のボタン", () => {
  it("動いているものには停止と削除、止まったものと失敗したものには再開と削除を出し、途中のものには進みだけを出す", () => {
    expect(buttons(show(container()))).toEqual([["stop", false], ["delete", false]]);
    for (const state of ["stopped", "failed"]) expect(buttons(show(container({ state })))).toEqual([["resume", false], ["delete", false]]);
    const stopping = show(container({ state: "stopping" }));
    expect(buttons(stopping)).toEqual([]);
    expect(stopping.querySelector('[data-part="control-progress"]')!.textContent).toContain("最長 120 秒");
  });

  it("つながらないときと、マシンが止まっているときは押せず、理由を出す", () => {
    const stopped = container({ state: "stopped" });
    const offline = show(stopped, machine(), false);
    expect([buttons(offline), reason(offline)]).toEqual([[["resume", true], ["delete", true]], "つながると使えます"]);
    const down = show(stopped, machine({ state: "offline" }));
    expect([buttons(down), reason(down)]).toEqual([[["resume", true], ["delete", true]], "つながっていません"]);
    const paused = show(container(), machine({ paused: true }));
    expect([buttons(paused), reason(paused)]).toEqual([[["stop", true], ["delete", true]], "一時停止しています"]);
    expect(reason(show(container(), null))).toBe("つながっていません");
  });

  it("チームでの使用がオフでも、停止と削除はできる", () => {
    const at = { online: true, machine: machine({ enabled_team_ids: ["team_b"] }), teamId: TEAM };
    expect((["stop", "resume", "delete"] as const).map((kind) => controlBlock(kind, at))).toEqual([null, "local.start.block.teamOff", null]);
  });

  it("停止を押すと最長 120 秒かかることを示し、未保存の変更があるものの削除では数を示す", () => {
    const running = show(container());
    click(running.querySelector('[data-control="stop"]'));
    expect(running.querySelector("dialog")!.textContent).toContain("最長 120 秒");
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
