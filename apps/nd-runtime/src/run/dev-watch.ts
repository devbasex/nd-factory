import type { DevContainerCommand } from "@nd-factory/contracts/runtime-channel/dev-containers";
import type { DevContainer } from "@nd-factory/contracts/rows/local";
import type { CollectorContext } from "../collect.ts";
import type { CommandResult } from "../command.ts";
import { createDevContainerRelay } from "../dev-container-relay.ts";
import { DEV_CONTAINERS_POLL_MS, type DevContainerDeps, type DevContainerScan, type ProbeCache, readDevContainerChoices, scanDevContainers } from "../dev-containers.ts";
import type { RunArea } from "./area.ts";
import type { RunBase } from "./base.ts";
import type { Readings } from "./readings.ts";

// 開発コンテナの調べと、フロントで選んだ開発コンテナの中継

export type DevWatch = Awaited<ReturnType<typeof createDevWatch>>;

export async function createDevWatch({ dir, initial, io, keep, log, muted, now, signal, status, waker }: RunBase, collector: CollectorContext, readings: Readings) {
  /** 最後に調べた開発コンテナの一覧（調べ終えるまでは null）と、最後に 2xx を受けた一覧（メモリ。起動の後に 1 回は送る） */
  let devContainers: readonly DevContainer[] | null = null;
  let sentDevContainers: string | null = null;
  /** 一度でも一覧に出たコンテナ。止まっていても一覧に残すために、`state.json` に残す */
  let seenDevContainers = [...(initial.dev_containers ?? [])];
  const devProbes: ProbeCache = new Map();
  let devRecheckedAt = 0;
  let devPollAtMs = 0;
  let devPolling = false;
  const devDeps: DevContainerDeps = { docker: collector.docker, uid: io.uid, collectorName: collector.name, signal };
  const devChoices = await readDevContainerChoices(dir);
  /** 持ち主が PC で自分のものとして選んだコンテナ。持ち主の判定に使う */
  let devAdded: ReadonlySet<string> = new Set(devChoices.added);
  const relay = createDevContainerRelay({
    ...devDeps,
    bundlePath: collector.bundlePath,
    choices: initial.dev_container_choices ?? [],
    onRecreated: (containerId) => {
      // 作り直したコンテナでは、同じ会話ログでもファイルの番号が変わる。中身の続きかは、直前の要約値で確かめる
      for (const record of readings.records) if (record.container_id === containerId) Object.assign(record, { dev: 0, ino: 0 });
    },
    onProblem: (reason) => log("dev_container_problem", { reason }),
  });
  const devContainersDue = (): boolean => !muted && !status.paused && devContainers !== null && JSON.stringify(devContainers) !== sentDevContainers;
  /** 開発コンテナを調べる。調べられなければ null */
  const scan = async (): Promise<DevContainerScan | null> => {
    const { added, rechecked_at } = await readDevContainerChoices(dir);
    if (rechecked_at !== devRecheckedAt) devProbes.clear();
    devRecheckedAt = rechecked_at;
    devAdded = new Set(added);
    // 起動の後、収集コンテナをまだ読めていない間は、前に集めていたものを使う。フロントで選んだものは、設置できているかを relay が決める
    const relayed = new Set(relay.choices().flatMap((c) => c.installed?.docker_container_id ?? []));
    const collected = (readings.collectorLast?.containers.flatMap((c) => c.docker_container_id ?? []) ?? seenDevContainers.flatMap((c) => (c.shown ? [c.docker_container_id] : []))).filter((id) => !relayed.has(id));
    const hints = { added: devAdded, known: new Set(seenDevContainers.map((c) => c.docker_container_id)), collected: new Set(collected) };
    return await scanDevContainers(devDeps, hints, devProbes);
  };
  /** 間隔が来ていれば、開発コンテナを調べ始める。終わりは待たず、会話の送信を止めない。一時停止の間と、会話を送らない設定では調べない */
  const pollDevContainers = (at: number): void => {
    if (muted || status.paused || devPolling || at < devPollAtMs) return;
    devPollAtMs = at + DEV_CONTAINERS_POLL_MS;
    devPolling = true;
    void (async () => {
      const found = await scan();
      if (found === null) return;
      devContainers = await relay.apply(found, devAdded);
      // 中を一時的に見られなかったコンテナは、忘れずに残す
      const unread = seenDevContainers.filter((c) => found.excluded.some((e) => e.id === c.docker_container_id && e.reason === "unreadable"));
      seenDevContainers = [...devContainers.map((c) => ({ docker_container_id: c.docker_container_id, shown: c.state === "shown" })), ...unread];
      if (devContainersDue()) waker.wake();
    })()
      .catch(() => {
        if (signal?.aborted !== true) log("dev_containers_not_read", { reason: "error" });
      })
      .finally(() => {
        devPolling = false;
        // 調べている間に、持ち主が選び直した
        if (now() >= devPollAtMs) waker.wake();
      });
  };
  /** 次の間隔を待たずに調べる */
  const pollSoon = (): void => {
    devPollAtMs = 0;
  };
  let sentDevInput: boolean | null = null;
  keep(() => ({ dev_containers: seenDevContainers, dev_container_choices: [...relay.choices()] }));

  const area: RunArea = {
    unreported: () => devContainersDue() || dev.input !== sentDevInput,
    heartbeat: () => (devContainersDue() && devContainers !== null ? { dev_containers: [...devContainers] } : {}),
    reported: (body) => {
      sentDevInput = body.dev_container_input ?? null;
      if (body.dev_containers !== undefined) sentDevContainers = JSON.stringify(body.dev_containers);
    },
    heard: (response) => {
      if (!muted && response.dev_container_document_places !== undefined) void relay.placeDocuments(devAdded, response.dev_container_document_places);
      // フロントの人が待っているので、次の間隔を待たずに調べて、置くか消す
      if (response.dev_containers_wanted !== undefined && relay.want(response.dev_containers_wanted)) {
        pollSoon();
        waker.wake();
      }
    },
    poll: pollDevContainers,
    clockBack: pollSoon,
  };

  const dev = {
    relay,
    added: (): ReadonlySet<string> => devAdded,
    /** nd ランタイムのコンテナのために調べる。一時停止の間と、会話を送らない設定では調べず、null */
    scan: async (): Promise<DevContainerScan | null> => (muted || status.paused ? null : await scan()),
    /** nd ランタイムのコンテナが頼んだ、決まったコマンドを打つ。相手が許したものでなければ null */
    run: async (dockerId: string, command: DevContainerCommand): Promise<CommandResult | null> => await relay.run(devAdded, dev.input, dockerId, command),
    /** フロントで選んだ開発コンテナを読む。その会話は、収集コンテナの状態によらずに扱う */
    used: (): boolean => relay.choices().length > 0,
    /** 開発コンテナの会話への、フロントからの送信と回答を、持ち主が PC で許しているか。最後に 2xx を受けた値と違えば、待たずに知らせる */
    input: devChoices.input,
    /** 持ち主の選び直しを読む。繰り返しの 1 回ごとに呼ぶ */
    readInput: async (): Promise<void> => {
      dev.input = (await readDevContainerChoices(dir)).input;
    },
    area,
  };
  return dev;
}
