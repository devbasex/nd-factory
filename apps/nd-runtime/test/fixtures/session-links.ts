import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_PROTOCOL } from "@nd-factory/contracts/runtime-channel";
import type { CommandRunner } from "../../src/command.ts";
import type { SessionOperationParts } from "../../src/docker-operations/area.ts";
import type { EditorExec } from "../../src/editor.ts";
import { createRuntimeContainer, RUNTIME_CONTAINER, type RuntimeContainer } from "../../src/runtime-container.ts";
import { type CarryWork, createCarryWork } from "../../src/session-carry-work.ts";
import { sessionNames } from "../../src/session-containers.ts";
import { createSessionJobs } from "../../src/session-jobs.ts";
import { createSessionLinks, type SessionLinks } from "../../src/session-links.ts";
import { sha256Hex } from "../../src/tail.ts";
import type { openTerminalShell } from "../../src/terminal-shell.ts";
import { MACHINE_ID } from "../support.ts";
import { type FakePartDocker, fakePartDocker, noOperationTargets } from "./runtime-container.ts";

// セッションのつなぎと再開用のコピーの中身の扱いを、本体の中の実装か、偽の Docker の中で動かす本物のコンテナの部分で行う。どちらも、Docker の決めた操作の先は渡された偽物になる

export const LINK_SIDES = ["本体", "コンテナの部分"] as const;
export type LinkSide = (typeof LINK_SIDES)[number];

const PART = "// コンテナの部分\n";
const refuse = (): Promise<never> => Promise.reject(new Error("使わない"));

export type LinkWorld = {
  readonly links: SessionLinks;
  readonly carries: CarryWork;
  readonly part: FakePartDocker;
  readonly container: RuntimeContainer;
  /** 新しいコンテナの部分を置いて開き直す。`source` が違えば新しい版になる */
  renew(source?: string): Promise<void>;
  close(): Promise<void>;
};

export type LinkWorldOptions = {
  /** セッションのコンテナの中で打つ `docker exec -i` */
  readonly exec?: (args: readonly string[]) => Promise<EditorExec>;
  readonly openShell?: typeof openTerminalShell;
  /** セッションのコンテナへ打つ `docker`。nd ランタイムのコンテナへ打つものは、いつも偽物が受ける */
  readonly docker?: CommandRunner;
  readonly inUse?: () => boolean;
  /** セッションのコンテナの操作が、本体から取るもの。省くと使えない */
  readonly sessionParts?: Partial<SessionOperationParts>;
};

/** `sessions` は、動いているセッション */
export async function createLinkWorld(side: LinkSide, sessions: readonly string[], { exec = refuse, openShell = refuse, docker, inUse = () => false, sessionParts }: LinkWorldOptions = {}): Promise<LinkWorld> {
  const dir = await mkdtemp(join(tmpdir(), "nd-session-links-"));
  await mkdir(join(dir, "nd-relay"));
  const part = fakePartDocker(join(dir, "nd-relay"));
  for (const id of sessions) part.containers.set(sessionNames(id, MACHINE_ID).container, { running: true, labels: { "dev.nd-factory.machine": MACHINE_ID, "dev.nd-factory.role": "session" }, image: "x" });
  const container = await createRuntimeContainer({
    dir,
    machineId: MACHINE_ID,
    version: "2026.1227.900",
    image: "node:24.0.0-alpine",
    docker: async (args, opts) => (docker === undefined || (args[0] === "run" && args.includes(RUNTIME_CONTAINER)) || args.some((arg) => arg.startsWith(RUNTIME_CONTAINER)) ? await part.run(args) : await docker(args, opts)),
    exec: async (args) => (args.includes("agent") ? await part.exec(args) : await exec(args)),
    maskOf: async () => null,
    ...noOperationTargets,
    sessionParts: { ...noOperationTargets.sessionParts, ...sessionParts },
    openShell,
    startable: async () => true,
    inUse,
    removeCollector: async () => undefined,
    restoreCollector: async () => undefined,
    now: Date.now,
    log: () => undefined,
  });
  const local = createSessionJobs({ runnerOf: () => refuse, maskedRunnerOf: () => refuse, sharedRunnerOf: () => refuse, operate: async (operation) => await container.operate(operation), readRelayFile: async () => null });
  const renew = async (source = PART): Promise<void> => {
    await container.update({ version: `2026.1227.${901 + source.length}`, sha256: sha256Hex(source), protocol: CHANNEL_PROTOCOL }, true, async () => Buffer.from(source));
    await container.keep();
  };
  if (side === "コンテナの部分") {
    await renew();
    if (!container.open()) throw new Error("コンテナの部分が開かない");
  }
  return {
    links: createSessionLinks(container, local),
    carries: createCarryWork({ part: container, local, operate: async (operation) => await container.operate(operation) }),
    part,
    container,
    renew,
    close: async () => {
      container.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}
