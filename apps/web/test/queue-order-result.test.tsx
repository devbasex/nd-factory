import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { type OrderBlock, useQueueOrder } from "../src/screens/local/queue-order.tsx";
import { QueuePanelBody } from "../src/screens/local/queue-panel.tsx";
import type { SessionQueue } from "../src/screens/local/queue-view.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { settle } from "./support/screen-io.ts";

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

function setup(block: OrderBlock | null = null) {
  const server = { refused: null as string | null, queue };
  const sent: Record<string, unknown>[] = [];
  const client = {
    call: async (_name: string, items: readonly Record<string, unknown>[]): Promise<ApiReply> => {
      sent.push(items[0]!);
      const reply = server.refused === null ? { ok: true, item: { session_id: SES, order_id: ORDER } } : { ok: false, status: 409, reason: server.refused };
      return { kind: "response", status: 200, result: { ok: true, results: [reply] as never }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R17">;
  const container = (result: Record<string, unknown> | null) => ({ machine_id: MACHINE, session_id: SES, state: "running", ...(result === null ? {} : { queue_order: { order_id: ORDER, repo: "web", names: ["#13", "#11", "#12"], at: AT, ...result } }) }) as unknown as ContainerRow;
  function Panel({ result }: { result: Record<string, unknown> | null }) {
    const ordering = useQueueOrder(client, io, { machineId: MACHINE, container: container(result), queue: server.queue, receivedAt: AT, block });
    return <QueuePanelBody queue={server.queue} ordering={ordering} receivedAt={null} halted={false} search="" now={NOW} />;
  }
  const { host, rerender } = render(<Panel result={null} />);
  return { host, sent, server, result: (result: Record<string, unknown>) => rerender(<Panel result={result} />), redraw: () => rerender(<Panel result={null} />) };
}

const shown = (host: HTMLElement) => [...host.querySelectorAll('section[data-card="before"] [data-entry]')].map((e) => e.getAttribute("data-entry"));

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

  it("持ち手から選んだ後も、動かした行の持ち手にフォーカスが残り、続けて動かせる", async () => {
    const { host, sent } = setup();
    const handle = (name: string) => host.querySelector<HTMLElement>(`[data-entry="web/${name}"] [data-part="order-handle"] .nd-menu-button`)!;
    for (const [name, control] of [["#13", "order-up"], ["#13", "order-top"]] as const) {
      click(handle(name));
      click(host.querySelector(`[data-entry="web/${name}"] [data-control="${control}"]`));
      expect(document.activeElement).toBe(handle(name));
      await settle();
    }
    expect(sent.map((item) => item["names"])).toEqual([["#11", "#13", "#12"], ["#13", "#11", "#12"]]);
    // 確認のダイアログを出さない
    expect(host.querySelector('[role="dialog"], dialog[open]')).toBeNull();
  });

  it.each([
    ["PC がつながっていない", "machine", "containers_unavailable", "PC の接続を確認する"],
    ["PC の版が古い", null, "runtime_outdated", "nd ランタイムを更新する"],
    ["NDF が古い", "unsupported", "order_unavailable", "セッションを停止してから再開する"],
  ] as const)("%sと断られたら、並べた順を残して理由と次の一手を出し、押すと今の顔ぶれで渡す", async (_name, block, reason, step) => {
    const { host, sent, server, redraw } = setup(block);
    server.refused = reason;
    click(host.querySelector('[data-entry="web/#13"] .nd-menu-button'));
    click(host.querySelector('[data-entry="web/#13"] [data-control="order-top"]'));
    await settle();
    expect(shown(host)).toEqual(["web/#13", "web/#11", "web/#12"]);
    const held = () => host.querySelector<HTMLElement>('[data-part="order-held"]');
    expect(held()?.textContent).toContain("並べた順は、まだ渡していません");
    expect(held()?.textContent).toContain(step);

    // 待つ間に #11 が流れ始めても、押すまで渡さず、残りを並べた順で渡す
    server.refused = null;
    server.queue = { ...queue, items: queue.items.filter(({ name }) => name !== "#11") };
    redraw();
    await settle();
    expect(sent).toHaveLength(1);
    click(buttonNamed(held()!, "同じ内容でもう一度"));
    await settle();
    expect(sent.at(-1)?.["names"]).toEqual(["#13", "#12"]);
    expect(held()).toBeNull();
  });

  it("断られて残した並びは、元の順に戻せる", async () => {
    const { host, server } = setup("machine");
    server.refused = "containers_unavailable";
    click(host.querySelector('[data-entry="web/#13"] .nd-menu-button'));
    click(host.querySelector('[data-entry="web/#13"] [data-control="order-top"]'));
    await settle();
    click(buttonNamed(host, "元の順に戻す"));
    expect(shown(host)).toEqual(["web/#11", "web/#12", "web/#13"]);
    expect(host.querySelector('[data-part="order-held"]')).toBeNull();
  });

  it.each(["not_owner", "offline", "halted"] as const)("持ち主でないか、端末がオフラインか、止まったセッションなら（%s）、動かす手を出さない", (block) => {
    expect(setup(block).host.querySelector('[data-part="order-handle"]')).toBeNull();
  });
});

describe("動かした並びをやめるとき", () => {
  /** #13 を先頭へ動かし、API が受けた（refused があれば断った）所 */
  async function moved(refused: string | null = null) {
    const panel = setup();
    panel.server.refused = refused;
    click(panel.host.querySelector('[data-entry="web/#13"] .nd-menu-button'));
    click(panel.host.querySelector('[data-entry="web/#13"] [data-control="order-top"]'));
    await settle();
    return { ...panel, problem: () => panel.host.querySelector('[data-part="order-problem"]')?.textContent ?? null };
  }
  const [BEFORE, MOVED] = [["web/#11", "web/#12", "web/#13"], ["web/#13", "web/#11", "web/#12"]];

  it("待っても通らない理由で断られたら、元の順へ戻して理由を出す", async () => {
    const { host, problem } = await moved("forbidden");
    expect(shown(host)).toEqual(BEFORE);
    expect(problem()).toContain("元の順に戻しました");
    expect(host.querySelector('[data-part="order-held"]')).toBeNull();
  });

  it("NDF が受けたら、その後に届いたキューの並びに合わせる。受ける前のキューでは戻さない", async () => {
    const { host, result, problem } = await moved();
    result({ state: "applied" });
    expect(shown(host)).toEqual(MOVED);
    result({ state: "applied", at: new Date(NOW - 1).toISOString() });
    expect(shown(host)).toEqual(BEFORE);
    expect(problem()).toBeNull();
  });

  it("届いたキューが動かした並びになれば、その後はキューの並びを見せる", async () => {
    const { host, server, redraw } = await moved();
    server.queue = { ...queue, items: [2, 0, 1].map((at, i) => ({ ...queue.items[at]!, position: i + 1 })) };
    redraw();
    expect(shown(host)).toEqual(MOVED);
    server.queue = queue;
    redraw();
    expect(shown(host)).toEqual(BEFORE);
  });

  it("結果が 3 分を過ぎても届かなければ、元の順へ戻す。NDF が受けていれば待つ", async () => {
    const clock = vi.spyOn(io.clock, "epochMs");
    const { host, redraw, result, problem } = await moved();
    clock.mockReturnValue(NOW + 3 * 60_000);
    redraw();
    expect(shown(host)).toEqual(MOVED);
    clock.mockReturnValue(NOW + 3 * 60_000 + 1);
    result({ state: "applied" });
    expect(shown(host)).toEqual(MOVED);
    redraw();
    expect(shown(host)).toEqual(BEFORE);
    expect(problem()).toContain("元の順に戻しました");
    clock.mockRestore();
  });
});
