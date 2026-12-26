import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { useQueueOrder } from "../src/screens/local/queue-order.tsx";
import { QueuePanelBody } from "../src/screens/local/queue-panel.tsx";
import type { SessionQueue } from "../src/screens/local/queue-view.ts";
import { click, NOW, render, unmountAll } from "./support/render.tsx";

// 順番待ちの並び順を渡した後の、NDF の結果の反映（#1580）。値はどれも作り物

type ContainerRow = ListRow<"session_containers.list">;

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const ORDER = "01935b4e-7c2a-7d10-8f3e-000000000d01";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const AT = new Date(NOW).toISOString();

const queue: SessionQueue = {
  command: "supervisor",
  status_version: "1",
  state: "running",
  concurrency: 1,
  running: 0,
  order: true,
  items: ["#11", "#12", "#13"].map((name, i) => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: null, position: i + 1, waits: [{ kind: "slot", issues: [] }] })),
  runs: [],
};
const io = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

function setup() {
  const sent: Record<string, unknown>[] = [];
  const client = {
    call: async (_name: string, items: readonly Record<string, unknown>[]): Promise<ApiReply> => {
      sent.push(items[0]!);
      return { kind: "response", status: 200, result: { ok: true, results: [{ ok: true, item: { session_id: SES, order_id: ORDER } }] as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R17">;
  const container = (result: Record<string, unknown> | null) => ({ machine_id: MACHINE, session_id: SES, state: "running", ...(result === null ? {} : { queue_order: { order_id: ORDER, repo: "web", names: ["#13", "#11", "#12"], at: AT, ...result } }) }) as unknown as ContainerRow;
  function Panel({ result }: { result: Record<string, unknown> | null }) {
    const ordering = useQueueOrder(client, io, { machineId: MACHINE, container: container(result), queue, receivedAt: AT, block: null })!;
    return <QueuePanelBody queue={queue} ordering={ordering} receivedAt={null} halted={false} search="" now={NOW} />;
  }
  const { host, rerender } = render(<Panel result={null} />);
  return { host, sent, result: (result: Record<string, unknown>) => rerender(<Panel result={result} />) };
}

const shown = (host: HTMLElement) => [...host.querySelectorAll('section[data-card="before"] [data-entry]')].map((e) => e.getAttribute("data-entry"));

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

describe("並び順を渡した結果", () => {
  it("動かした順をすぐ見せ、NDF が受けられなかったら元の順へ戻して理由を出す", async () => {
    const { host, sent, result } = setup();
    click(host.querySelector('[data-entry="web/#13"] .nd-menu-button'));
    click(host.querySelector('[data-entry="web/#13"] [data-control="order-top"]'));
    expect(shown(host)).toEqual(["web/#13", "web/#11", "web/#12"]);
    await settle();
    expect(sent).toEqual([expect.objectContaining({ machine_id: MACHINE, session_id: SES, repo: "web", names: ["#13", "#11", "#12"] })]);
    expect(host.querySelector('[data-part="order-problem"]')).toBeNull();

    result({ state: "failed", problem: "計画が中断しています" });
    expect(shown(host)).toEqual(["web/#11", "web/#12", "web/#13"]);
    const problem = host.querySelector('[data-part="order-problem"]')?.textContent;
    for (const part of ["元の順に戻しました", "計画が中断しています"]) expect(problem).toContain(part);
  });
});
