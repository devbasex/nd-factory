import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acceptsProtocol, CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectOnce, createCollectorContext } from "../src/collect.ts";
import { containerMain } from "../src/container-main.ts";
import { createRuntimeContainer, RUNTIME_CONTAINER, type RuntimeContainer, type RuntimeContainerDeps } from "../src/runtime-container.ts";
import { sha256Hex } from "../src/tail.ts";
import { addContainerSession, collectExecs, fakeDocker, makeContainer } from "./fixtures/collector.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets, speaking } from "./fixtures/runtime-container.ts";
import { jsonlLine } from "./fixtures/sessions.ts";
import { MACHINE_ID } from "./support.ts";

// nd ランタイムのコンテナの世話（#1765）。偽の Docker の中で本物のコンテナの部分を動かし、開く・任せる・戻すを確かめる

const PART = "// コンテナの部分\n";
const NEXT = "// 次のコンテナの部分\n";
const IMAGE = `node:24.0.0-alpine@sha256:${"5".repeat(64)}`;
const HOUR = 3_600_000;

let root: string;
let volume: string;
let docker: FakePartDocker;
let now: number;
let logs: string[];
let collectors: string[];
let opened: RuntimeContainer[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-part-"));
  volume = join(root, "nd-relay");
  await mkdir(volume);
  docker = fakePartDocker(volume);
  [now, logs, collectors, opened] = [HOUR, [], [], []];
});
afterEach(async () => {
  for (const one of opened) one.close();
  await rm(root, { recursive: true, force: true });
});

const create = async (over: Partial<RuntimeContainerDeps> = {}): Promise<RuntimeContainer> => {
  const made = await createRuntimeContainer({
    dir: root,
    machineId: MACHINE_ID,
    version: "2026.1221.900",
    image: IMAGE,
    docker: docker.run,
    exec: docker.exec,
    maskOf: async () => null,
    ...noOperationTargets,
    startable: async () => true,
    inUse: () => false,
    removeCollector: async () => void collectors.push("remove"),
    restoreCollector: async () => void collectors.push("restore"),
    now: () => now,
    log: (kind) => void logs.push(kind),
    ...over,
  });
  opened.push(made);
  return made;
};
const offer = (content: string, protocol = CHANNEL_PROTOCOL) => ({ version: "2026.1221.901", sha256: sha256Hex(content), protocol });
const place = async (container: RuntimeContainer, content = PART, protocol = CHANNEL_PROTOCOL): Promise<void> => await container.update(offer(content, protocol), true, async () => Buffer.from(content));
const placed = (): Promise<string | null> => readFile(join(root, "nd-runtime-container.mjs"), "utf8").catch(() => null);
const argsOf = (command: string): string[][] => docker.calls.filter((args) => args[0] === command);
/** 起きないコンテナの部分 */
const broken = async (): Promise<void> => undefined;

describe("置き換え", () => {
  it("コンテナを作って通り道を開き、会話の収集を任せてから収集コンテナを消す。動いているセッションには触れない", async () => {
    await addContainerSession(await makeContainer(volume, "c1", { dockerId: "d1" }), "s1", { content: jsonlLine(1) });
    docker.containers.set("nd-ses-1", { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
    const container = await create();
    await place(container);
    await container.keep();
    expect(container.open()).toBe(true);
    expect(collectors).toEqual(["remove"]);

    // 収集コンテナへの docker exec を打たずに、通り道で同じ結果を受ける
    const old = fakeDocker(volume);
    const ctx = { ...createCollectorContext(old.run, {}, join(root, "nd-runtime.mjs")), part: container };
    expect(await collectOnce(ctx, [])).toMatchObject({ op: "collect", sessions: [{ container_id: "c1", file: { session_id: "s1" } }] });
    expect(collectExecs(old)).toEqual([]);
    for (const args of docker.calls.filter(([command]) => ["stop", "kill", "rm", "restart"].includes(command!))) expect(args.join(" ")).not.toContain("nd-ses-1");
  });

  it("コンテナに、Docker のソケット・接続先・端末キーのある状態ディレクトリ・ホストのパス・ネットワークを渡さない", async () => {
    const container = await create();
    await place(container);
    await container.keep();
    const [args = []] = argsOf("run");
    const text = args.join(" ");
    expect(text).toContain("--network none");
    expect(text).toContain("--restart no");
    expect(args.filter((_, i) => args[i - 1] === "--mount")).toEqual(["type=volume,src=nd-relay,dst=/nd-relay", "type=volume,src=nd-runtime-state,dst=/nd-runtime-state"]);
    for (const given of ["docker.sock", "DOCKER_HOST", root, "type=bind", "--volume", "-v", "--env", "-e", "--privileged", "--cap-add"]) expect(args.some((arg) => arg === given || (given.length > 2 && arg.includes(given)))).toBe(false);
    // 入れるのは、確かめた配布物の 1 つだけ
    expect(argsOf("cp")).toEqual([["cp", join(root, "nd-runtime-container.mjs"), `${RUNTIME_CONTAINER}:/opt/nd-runtime/nd-runtime-container.mjs`]]);
  });

  describe("状態のボリュームの無い、前の形のコンテナ（#3285）", () => {
    const OTHERS = ["nd-ses-1", "nd-ses-1-docker"];
    beforeEach(() => {
      const labels = (role: string) => ({ "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": role });
      docker.containers.set(RUNTIME_CONTAINER, { running: true, labels: labels("runtime"), image: IMAGE, volumes: ["nd-relay"] });
      docker.containers.set(OTHERS[0]!, { running: true, labels: labels("session"), image: "x", volumes: ["nd-relay"] });
      docker.containers.set(OTHERS[1]!, { running: true, labels: labels("docker"), image: "y" });
    });

    it("1 回だけ作り直して、自分のラベルを付けた状態のボリュームをマウントする", async () => {
      const container = await create();
      await place(container);
      await container.keep();
      expect(container.open()).toBe(true);
      expect(docker.containers.get(RUNTIME_CONTAINER)?.volumes).toEqual(["nd-relay", "nd-runtime-state"]);
      expect(argsOf("volume")).toEqual([["volume", "create", "--label", `dev.nd-factory.machine=${MACHINE_ID}`, "--label", "dev.nd-factory.role=runtime", "nd-runtime-state"]]);

      // 本体が起き直しても、今の形のコンテナはそのまま使う
      container.close();
      const again = await create();
      await again.keep();
      expect(again.open()).toBe(true);
      expect(argsOf("run")).toHaveLength(1);
    });

    it("作り直しの間も、開けずに消すまでの間も、止める・消すのは nd ランタイムのコンテナだけにする", async () => {
      docker.agent = broken;
      const container = await create();
      await place(container);
      for (let i = 0; i < 4; i += 1) await container.keep();
      const ending = docker.calls.filter((args) => args.some((arg) => ["stop", "kill", "rm", "restart"].includes(arg)));
      expect(ending.length).toBeGreaterThan(0);
      expect(new Set(ending.map((args) => args.join(" ")))).toEqual(new Set([`rm --force ${RUNTIME_CONTAINER}`]));
      for (const name of OTHERS) expect(docker.containers.get(name)?.running).toBe(true);
    });
  });

  it("PC を休ませている間と予備タンクの無い間は起こさない。Docker が止まっている間は失敗に数えず、戻ったら開く", async () => {
    let startable = false;
    const container = await create({ startable: async () => startable });
    await place(container);
    await container.keep();
    expect(docker.calls).toEqual([]);
    startable = true;
    docker.down = true;
    for (let i = 0; i < 5; i += 1) await container.keep();
    expect(container.open()).toBe(false);
    docker.down = false;
    await container.keep();
    expect(container.open()).toBe(true);
  });

  it("ほかの登録のコンテナが同じ名前を使っていれば、触れずに前の実装のまま動く", async () => {
    docker.containers.set(RUNTIME_CONTAINER, { running: true, labels: { "dev.nd-factory.machine": "mch_other", "dev.nd-factory.role": "runtime" }, image: IMAGE });
    const container = await create();
    await place(container);
    await container.keep();
    expect(container.open()).toBe(false);
    expect(docker.calls.every(([command]) => command === "container")).toBe(true);
  });
});

describe("前の実装へ戻す", () => {
  it.each([
    ["起きない", broken],
    ["違う SHA-256 を名乗る", speaking(() => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256: "0".repeat(64), protocol: CHANNEL_PROTOCOL } }], sha256Hex)],
    ["受けない取り決めを名乗る", speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL + 1 } }], sha256Hex)],
    ["形の違う行を出す", speaking(() => ["hello"], sha256Hex)],
    ["名乗る前に Docker の操作を頼む", speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "docker", params: { name: "container_states" } }, { jsonrpc: "2.0", id: 2, method: "hello", params: { sha256: `${sha256}0`, protocol: CHANNEL_PROTOCOL } }], sha256Hex)],
    ["最初の仕事に違う形で答える", speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL } }], sha256Hex, { op: "sweep", removed: [] })],
  ])("%sコンテナの部分には任せず、3 回で止めてコンテナを消す", async (_, agent) => {
    docker.agent = agent;
    const container = await create();
    await place(container);
    for (let i = 0; i < 4; i += 1) await container.keep();
    expect(container.open()).toBe(false);
    expect(argsOf("ps")).toEqual([]);
    expect(argsOf("cp")).toHaveLength(3);
    expect(docker.containers.has(RUNTIME_CONTAINER)).toBe(false);
    // 収集コンテナは消していないので、作り直さない
    expect(collectors).toEqual([]);
  });

  it("続けて開けない間は、1 分・5 分・15 分と間隔を延ばして開き直し、15 分より延ばさない。開ければ収集を任せ直す", async () => {
    docker.agent = broken;
    const container = await create();
    await place(container);
    for (let i = 0; i < 4; i += 1) await container.keep();
    for (const [index, minutes] of [1, 5, 15, 15].entries()) {
      now += minutes * 60_000 - 1;
      await container.keep();
      expect(argsOf("cp")).toHaveLength(3 + index);
      now += 1;
      await container.keep();
      expect(argsOf("cp")).toHaveLength(4 + index);
      // 失敗を数えて、次の間隔を待ち始める
      await container.keep();
    }
    docker.agent = null;
    now += 15 * 60_000;
    await container.keep();
    expect(container.open()).toBe(true);
    expect(collectors.at(-1)).toBe("remove");
  });

  const cutOnce = async (container: RuntimeContainer): Promise<void> => {
    await container.keep();
    expect(container.open()).toBe(true);
    docker.cut();
    await vi.waitFor(() => expect(container.open()).toBe(false));
  };

  it.each([
    ["Docker が応えない", async (container: RuntimeContainer) => {
      docker.down = true;
      await container.keep();
      docker.down = false;
    }],
    ["Docker が起き直してコンテナが止まっている", async () => void (docker.containers.get(RUNTIME_CONTAINER)!.running = false)],
  ])("%sときに切れた分は、失敗に数えない", async (_, restart) => {
    const container = await create();
    await place(container);
    for (let i = 0; i < 5; i += 1) {
      await cutOnce(container);
      await restart(container);
    }
    await container.keep();
    expect(container.open()).toBe(true);
    expect(logs).not.toContain("runtime_container_stopped");
  });

  it("10 分より長く開いていたら、続けて失敗した数を 0 に戻す", async () => {
    const container = await create();
    await place(container);
    for (let i = 0; i < 2; i += 1) await cutOnce(container);
    await container.keep();
    now += 10 * 60_000;
    await cutOnce(container);
    await cutOnce(container);
    await container.keep();
    expect(container.open()).toBe(true);
    expect(logs).not.toContain("runtime_container_stopped");
  });

  it("置き換えた後に切れ続けたら収集コンテナを作り直し、間の収集は「使っていない」でなく「動いていない」にする", async () => {
    const container = await create();
    await place(container);
    const missing = { ...createCollectorContext(fakeDocker(volume, { collector: "missing" }).run, {}, join(root, "nd-runtime.mjs")), part: container };
    for (let i = 0; i < 3; i += 1) {
      await container.keep();
      expect(container.open()).toBe(true);
      docker.cut();
      await vi.waitFor(() => expect(container.open()).toBe(false));
      expect(await collectOnce(missing, [])).toEqual({ unavailable: "not_running", failure: "not_open" });
    }
    await container.keep();
    expect(collectors.at(-1)).toBe("restore");
    expect(await collectOnce(missing, [])).toEqual({ unavailable: "not_used" });
  });

  describe("置き換えた後に、通り道が開くのを待つ間（#3172）", () => {
    const missing = (container: RuntimeContainer) => ({ ...createCollectorContext(fakeDocker(volume, { collector: "missing" }).run, {}, join(root, "nd-runtime.mjs")), part: container });
    /** 置き換え終えた後に、本体が起き直した所 */
    const restarted = async (over: Partial<RuntimeContainerDeps> = {}): Promise<RuntimeContainer> => {
      const before = await create();
      await place(before);
      await before.keep();
      before.close();
      return await create(over);
    };

    it("起動の直後は「待っている」とし、開けば集める", async () => {
      const container = await restarted();
      expect(await collectOnce(missing(container), [])).toEqual({ unavailable: "opening" });
      await container.keep();
      expect(await collectOnce(missing(container), [])).toMatchObject({ op: "collect" });
    });

    it("コンテナの部分を新しいものに入れ替える間も「待っている」とする", async () => {
      const container = await create();
      await place(container);
      await container.keep();
      await place(container, NEXT);
      let start = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        start = resolve;
      });
      docker.agent = async (io) => {
        await gate;
        return await containerMain(["agent"], { ...io, relayRoot: volume, stateRoot: `${volume}-state` });
      };
      const keeping = container.keep();
      await vi.waitFor(() => expect(container.open()).toBe(false));
      expect(await collectOnce(missing(container), [])).toEqual({ unavailable: "opening" });
      start();
      await keeping;
      expect(await collectOnce(missing(container), [])).toMatchObject({ op: "collect" });
    });

    it("開けなければ、「動いていない」とする", async () => {
      const container = await restarted();
      docker.agent = broken;
      await container.keep();
      expect(await collectOnce(missing(container), [])).toEqual({ unavailable: "not_running", failure: "not_open" });
    });

    it("試し始めてから 20 分たっても開かなければ、「動いていない」とする", async () => {
      const container = await restarted({ startable: async () => false });
      await container.keep();
      now += 20 * 60_000 - 1;
      expect(await collectOnce(missing(container), [])).toEqual({ unavailable: "opening" });
      now += 1;
      expect(await collectOnce(missing(container), [])).toEqual({ unavailable: "not_running", failure: "not_open" });
    });
  });

  it("新しいコンテナの部分が動かなければ、1 つ前へ戻して起こし直し、同じものは置き直さない", async () => {
    const container = await create();
    await place(container);
    await container.keep();
    await place(container, NEXT);
    docker.agent = broken;
    for (let i = 0; i < 4; i += 1) await container.keep();
    expect(await placed()).toBe(PART);
    docker.agent = null;
    await container.keep();
    expect(container.open()).toBe(true);
    await place(container, NEXT);
    expect(await placed()).toBe(PART);
    expect(collectors).not.toContain("restore");
  });
});

describe("片方だけが古いとき", () => {
  it("今と 1 つ前の取り決めだけを受ける", () => {
    expect([0, 1, 2, 3, 4].map((protocol) => acceptsProtocol(protocol, 3))).toEqual([false, false, true, true, false]);
  });

  it("本体だけが新しくなり、コンテナの部分が 1 つ前の取り決めでも動く。2 つ離れれば任せない", async () => {
    await place(await create());
    const newer = await create({ protocol: CHANNEL_PROTOCOL + 1, version: "2026.1222.900" });
    await newer.keep();
    expect(newer.open()).toBe(true);
    newer.close();
    const newest = await create({ protocol: CHANNEL_PROTOCOL + 2, version: "2026.1223.900" });
    await newest.keep();
    expect(newest.open()).toBe(false);
  });

  it("本体が受けられない取り決めと、SHA-256 の違うコンテナの部分は置かない", async () => {
    const container = await create();
    await place(container, NEXT, CHANNEL_PROTOCOL + 1);
    expect(await placed()).toBeNull();
    await container.update(offer(PART), true, async () => Buffer.from(NEXT));
    expect(await placed()).toBeNull();
    expect(container.stale()).toBe(true);
  });

  it("自動の更新がオフなら、まだ無いときと本体を更新した後だけ替える", async () => {
    const manual = async (container: RuntimeContainer, content: string): Promise<void> => await container.update(offer(content), false, async () => Buffer.from(content));
    const container = await create();
    await manual(container, PART);
    expect(await placed()).toBe(PART);
    expect(container.stale()).toBe(false);
    await manual(container, NEXT);
    expect(await placed()).toBe(PART);
    const updated = await create({ version: "2026.1222.900" });
    expect(updated.stale()).toBe(true);
    await manual(updated, NEXT);
    expect(await placed()).toBe(NEXT);
  });
});

it("断った頼みが続いて 10 回を超えたら、通り道を閉じる。記録に引数を残さない", async () => {
  const written: Record<string, unknown>[] = [];
  const empty = { op: "collect", containers: [], sessions: [], statuses: [], reads: [], questions: [], messages: [] };
  const asks = (count: number) => speaking((sha256) => [{ jsonrpc: "2.0", id: 1, method: "hello", params: { sha256, protocol: CHANNEL_PROTOCOL } }, ...Array.from({ length: count }, (_, i) => ({ jsonrpc: "2.0", id: i + 2, method: "docker", params: { name: "run_anything", secret: "値" } }))], sha256Hex, empty);
  docker.agent = asks(10);
  const container = await create({ log: (kind, fields) => void written.push({ kind, ...fields }) });
  const refused = () => written.filter((line) => line["kind"] === "runtime_container_refused");
  await place(container);
  await container.keep();
  await vi.waitFor(() => expect(refused()).toHaveLength(10));
  expect(container.open()).toBe(true);
  expect(refused()[0]).toEqual({ kind: "runtime_container_refused", operation: "run_anything" });
  container.close();

  docker.agent = asks(11);
  const again = await create();
  await again.keep();
  await vi.waitFor(() => expect(again.open()).toBe(false));
});

describe("開く途中の分かれ道と記録（現状固定。#3194）", () => {
  const PLACED = { kind: "runtime_container_updated", version: "2026.1221.901" };
  const OPENED = { kind: "runtime_container_opened", version: "2026.1221.901" };
  /** 記録を、種類と項目のまま集める */
  const recorded = async (over: Partial<RuntimeContainerDeps> = {}) => {
    const written: Record<string, unknown>[] = [];
    const container = await create({ log: (kind, fields) => void written.push({ kind, ...fields }), ...over });
    return { container, written };
  };

  it("通り道を開いている間に止めたら、開いた通り道を閉じ、置き換えたことにしない", async () => {
    let start = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      start = resolve;
    });
    docker.agent = async (io) => {
      await gate;
      return await containerMain(["agent"], { ...io, relayRoot: volume, stateRoot: `${volume}-state` });
    };
    const { container, written } = await recorded();
    await place(container);
    const keeping = container.keep();
    await vi.waitFor(() => expect(argsOf("cp")).toHaveLength(1));
    container.close();
    start();
    await keeping;
    expect([container.open(), container.replaced(), collectors]).toEqual([false, false, []]);
    expect(written).toEqual([PLACED]);
    // 止めた後は開かない
    await container.keep();
    expect(argsOf("cp")).toHaveLength(1);
  });

  it("置いたコンテナの部分が書き換えられていたら、動かさずに置き直しを待つ", async () => {
    const { container } = await recorded();
    await place(container);
    await writeFile(join(root, "nd-runtime-container.mjs"), "壊れた中身");
    expect(container.stale()).toBe(false);
    await container.keep();
    expect(docker.calls).toEqual([]);
    expect(container.stale()).toBe(true);
    await place(container);
    await container.keep();
    expect(container.open()).toBe(true);
  });

  it("利用者が使っている間は新しいコンテナの部分に替えず、使い終わったら替える", async () => {
    let inUse = true;
    const { container, written } = await recorded({ inUse: () => inUse });
    await place(container);
    await container.keep();
    await place(container, NEXT);
    await container.keep();
    expect(argsOf("cp")).toHaveLength(1);
    expect(await readFile(join(root, "nd-runtime-container.previous.mjs"), "utf8")).toBe(PART);
    inUse = false;
    await container.keep();
    expect(argsOf("cp")).toHaveLength(2);
    expect(written).toEqual([PLACED, OPENED, PLACED, OPENED]);
    // 新しいものが動くと確かめたので、1 つ前のものは残さない
    await expect(readFile(join(root, "nd-runtime-container.previous.mjs"))).rejects.toThrow();
  });

  it("起こせない理由を、Docker と名前の取り合いに分けて記録する", async () => {
    const { container, written } = await recorded();
    await place(container);
    docker.down = true;
    await container.keep();
    docker.down = false;
    docker.containers.set(RUNTIME_CONTAINER, { running: true, labels: {}, image: IMAGE });
    await container.keep();
    expect(written).toEqual([PLACED, { kind: "runtime_container_not_ready", reason: "docker" }, { kind: "runtime_container_not_ready", reason: "name_taken" }]);
  });

  it("取れないか SHA-256 の違うコンテナの部分と、動かずに 1 つ前へ戻したことを記録する", async () => {
    const { container, written } = await recorded();
    await container.update(offer(PART), true, async () => Promise.reject(new Error("取れない")));
    await container.update(offer(PART), true, async () => Buffer.from(NEXT));
    await place(container);
    await container.keep();
    await place(container, NEXT);
    docker.agent = broken;
    for (let i = 0; i < 4; i += 1) await container.keep();
    const failed = { kind: "runtime_container_failed", reason: "not_opened" };
    expect(written).toEqual([
      { kind: "runtime_container_not_updated", version: "2026.1221.901", reason: "fetch_failed" },
      { kind: "runtime_container_not_updated", version: "2026.1221.901", reason: "digest_mismatch" },
      PLACED,
      OPENED,
      PLACED,
      failed,
      failed,
      failed,
      { kind: "runtime_container_rolled_back", version: "2026.1221.901" },
    ]);
  });
});
