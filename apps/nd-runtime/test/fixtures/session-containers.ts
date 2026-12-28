import { join } from "node:path";
import { sessionReport, type SessionInstruction, type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import type { SessionManager } from "../../src/session-containers.ts";
import { createOperatingManager } from "./session-manager.ts";
import { MACHINE_ID } from "../support.ts";
import { type FakeDocker, NAMES, SES } from "./fake-docker.ts";
import { root } from "./session-root.ts";

export const TEAM = "team_01890a5d-ac96-774b-bcce-000000000001" as const;
export const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };
export const GIB = 1024 ** 3;

/** コンテナの中で打つコマンド。会話の Bash と同じ環境で打つ `ndf`（session-shell.ts）は、包んだ sh を外して返す */
export const insideOf = (command: readonly string[]): readonly string[] => (command[0] === "sh" && /exec ndf (--output-format=json )?"\$@"$/.test(command[2] ?? "") ? ["ndf", ...command.slice(4)] : command);
export const manager = (docker: FakeDocker, over: object = {}): SessionManager =>
  createOperatingManager({ dir: root, machineId: MACHINE_ID, docker: docker.runner, collectorName: "nd-relay-collector", bundlePath: join(root, "nd-runtime.mjs"), wait: async () => undefined, freeMemory: () => 4096, receiveSecrets: async () => [], receiveCloudTokens: async () => true, receiveHandoff: async () => null, forgetCloudTokens: () => undefined, deliverSettings: async () => undefined, onOutOfMemory: () => undefined, onReport: () => undefined, onProblem: () => undefined, ...over });
export const instruction = (over: Partial<SessionInstruction> = {}): SessionInstruction => ({ session_id: SES, generation: 1, kind: "start", repository: "acme/web", branch: null, confirmed: null, team_id: TEAM, ...over });

/** 指示を 1 つ終わらせ、できた知らせを送ったことにして返す */
export const process = async (m: SessionManager, ...instructions: SessionInstruction[]): Promise<SessionReport[]> => {
  m.accept(instructions, [TEAM]);
  await m.idle();
  const reports = [...m.reports()];
  for (const report of reports) sessionReport.parse(report);
  m.sent(reports);
  return reports;
};
export const DONE = { session_id: SES, generation: 1 };
export const sessionCreates = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "create" && c.includes(NAMES.container));
