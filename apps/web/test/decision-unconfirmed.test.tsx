import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { DecisionStatus, useDecision } from "../src/screens/shared/decision.tsx";
import type { RereadRow } from "../src/screens/shared/write.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// useDecision が、結果を確かめられない行ごとに出す文言・ボタンの押せる状態・「確かめ直す」・読み直しを固定する。
// 書き込みは行を直に返す作り物に差し替える

const writer = vi.hoisted(() => ({ submit: vi.fn(), recheck: vi.fn(), startAnew: vi.fn() }));
vi.mock("../src/screens/shared/use-writer.ts", () => ({ useWriter: () => writer }));

const reload = vi.fn();

function Probe() {
  const decision = useDecision({
    client: {} as RouteClient<"R6">,
    io: { device: null } as ScreenIo,
    op: "approvals.answer",
    ids: { approval_id: "a-1" },
    targetId: "a-1",
    projectId: "p-1",
    returnTo: "/",
    reload,
    onConfirmed: () => {},
  });
  return (
    <>
      <button type="button" disabled={decision.locked} onClick={() => decision.submit({}, {}, [])}>
        答える
      </button>
      <DecisionStatus decision={decision} state="waiting" delivery={null} held={false} online />
    </>
  );
}

async function answer(row: RereadRow) {
  writer.submit.mockResolvedValue({ kind: "unconfirmed", row, state: undefined, pending: { id: "local-1" } });
  const { host } = render(<Probe />);
  click(buttonNamed(host, "答える"));
  await act(async () => {});
  return host;
}

const notes = (host: HTMLElement) => [...host.querySelectorAll('[role="status"]')].map((e) => e.textContent);

afterEach(() => {
  unmountAll();
  vi.clearAllMocks();
});

describe("useDecision の結果を確かめられない行", () => {
  it.each<[RereadRow, string, boolean, boolean]>([
    ["not_confirmed", "確定していません。もう一度押せます", false, false],
    ["changed", "送った操作が確定したかは分かりません", true, false],
    ["in_progress", "処理中か、確定したかを確認できませんでした", true, true],
    ["unknown", "確定したかを確認できませんでした", true, true],
  ])("%s は文言「%s」を出して読み直す", async (row, note, locked, recheck) => {
    const host = await answer(row);
    expect(notes(host)).toEqual([note]);
    expect(buttonNamed(host, "答える")?.disabled).toBe(locked);
    expect(buttonNamed(host, "確認し直す") !== undefined).toBe(recheck);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
