import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { asksAt, type CombinationAsk, type CombinationSession, type CombinationTrouble, combinationName, expectOutcome, PC_COMBINATIONS, type PlacesCombination, type SessionsCombination } from "../../../packages/core/test/fixtures/pc-combinations.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { readSessionApprovals, type SessionPlace, waitingPlaces } from "../src/session-approvals.ts";
import { ndSessionMessageCommand } from "../src/session-messages.ts";
import { makeContainer } from "./fixtures/collector.ts";
import { createHarness } from "./fixtures/run-harness.ts";

// 1 台の PC で起きる組み合わせ（docs/nd-factory/refusal-rules.md）を、偽のコンテナから読んで送る一覧で確かめる。表は API の側と共有する

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-combinations-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const SESSION_IDS = { a: "ses_01890a5d-ac96-774b-bcce-00000000000a", b: "ses_01890a5d-ac96-774b-bcce-00000000000b", c: "ses_01890a5d-ac96-774b-bcce-00000000000c" } as const;
const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: "" });
const FAILED: CommandResult = { code: 1, stdout: "", stderr: "作り物の失敗" };
const nameOf = (repo: string): string => repo.slice(repo.indexOf("/") + 1);
const cloneOf = (repo: string): string => `/work/${nameOf(repo)}`;

/** 計画の、人の承認を待つ行（形は `ndf supervisor --status`。中身は作り物）。前の版の NDF は `repo` を出さない */
const planItem = ({ issue, repo }: CombinationAsk, version: CombinationSession["version"]) => ({
  kind: "issue",
  name: `#${issue}`,
  ...(version === "old" ? {} : { repo: cloneOf(repo) }),
  result: "asking",
  reason: "本番へのマージを承認するか",
  title: "絞り込み",
  approval: { what: "本番へのマージ", pulls: [`https://github.com/${repo}/pull/${issue}`], head: "0123456789abcdef0123456789abcdef01234567", into: "main へマージする", deploys_checked: [], risks: [] },
});

const PLAN_TROUBLES: Partial<Record<CombinationTrouble, CommandResult>> = { plan_failed: FAILED, plan_broken: ok('{"items": ['), plan_unknown_version: ok(JSON.stringify({ items: [], metrics: { status_version: 999 } })) };

/** セッションのコンテナの偽物。`trouble` が起きている間の `ndf`・`git`・`cat` の答えを返す */
function placeOf(session: CombinationSession, phase: number, trouble: CombinationTrouble | undefined): SessionPlace {
  const isSub = (path: string | undefined): boolean => path !== undefined && path !== cloneOf(session.main);
  const ndf: CommandRunner = async (args) => {
    if (args.includes("list")) return ok(JSON.stringify({ status: "ok", items: [], metrics: { ask_version: 1 } }));
    // `ndf run` が待つものは無く、承認はどれも計画（`ndf supervisor`）が待つ
    if (!args.includes("supervisor")) return ok(JSON.stringify({ items: [], metrics: { status_version: 1 } }));
    return PLAN_TROUBLES[trouble ?? "stopped"] ?? ok(JSON.stringify({ items: asksAt(session, phase).map((ask) => planItem(ask, session.version)), metrics: { status_version: 1 } }));
  };
  const git: CommandRunner = async (_args, opts) => {
    const repo = [session.main, ...session.subs].find((one) => cloneOf(one) === opts?.cwd);
    return repo === undefined || (trouble === "origin_unreadable" && isSub(opts?.cwd)) ? FAILED : ok(`git@github.com:${repo}.git\n`);
  };
  // `sh` は、クローンの名前と、クローンの `.ndf/project.json`（最後の引数が場所）を読む
  const sh: CommandRunner = async (args) => {
    if (args[1]?.includes("ND_RELAY_CONTAINER_NAME") === true) return ok(nameOf(session.main));
    return trouble === "tracker_unreadable" && isSub(args.at(-1)) ? FAILED : ok("");
  };
  return { container_id: SESSION_IDS[session.name], run: (command) => (command === "git" ? git : command === "sh" ? sh : ndf) };
}

/**
 * 段階ごとに、送る一覧からサーバーが残すべきと分かる依頼。一覧に無いコンテナと、全部は読めていない（`complete` が偽）一覧に無い依頼は、
 * 終わったと言っていないので前のまま残る
 */
async function keptByPhase({ sessions, phases }: SessionsCombination): Promise<string[][]> {
  const kept = new Map<string, readonly string[]>();
  const out: string[][] = [];
  for (const [phase, { trouble }] of phases.entries()) {
    for (const pc of new Set(sessions.map((session) => session.pc))) {
      // nd ランタイムは PC ごとに、動いているコンテナだけを読む
      const running = sessions.filter(({ name, pc: on }) => on === pc && trouble[name] !== "stopped" && trouble[name] !== "away");
      const read = await readSessionApprovals(running.map((session) => placeOf(session, phase, trouble[session.name])));
      const sent = waitingPlaces(read);
      for (const { name } of running) {
        const place = sent.find(({ container_id }) => container_id === SESSION_IDS[name]);
        if (place === undefined) continue;
        const approvals = read.find(({ container_id }) => container_id === SESSION_IDS[name])?.approvals ?? [];
        const listed = approvals.flatMap(({ digest, issue }) => (place.digests.includes(digest) ? [`${name}#${issue}`] : []));
        const incomplete = place.complete === false;
        kept.set(name, incomplete ? [...new Set([...(kept.get(name) ?? []), ...listed])] : listed);
      }
    }
    out.push([...kept.values()].flat().sort());
  }
  return out;
}

/** 断られた文を送った側の、コマンドの終了コードと、理由を出したか */
async function refusedMessage({ from, to, reason }: NonNullable<SessionsCombination["refused"]>) {
  const requests = join(root, "relay", SESSION_IDS[from], "session-messages");
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), SESSION_IDS[from]);
  await mkdir(join(root, "relay", SESSION_IDS[from]), { recursive: true });
  const err: string[] = [];
  const io = { home: root, stdin: Readable.from(["作り物の文"]), out: () => undefined, err: (line: string) => err.push(line) } as unknown as Io;
  const sleep = async () => {
    for (const name of await readdir(requests)) if (name.endsWith(".request")) await writeFile(join(requests, name.replace(/\.request$/, ".result")), JSON.stringify({ result: "refused", reason }));
  };
  const code = await ndSessionMessageCommand([`S${Object.keys(SESSION_IDS).indexOf(to) + 1}`, "--name", to], io, { relayRoot: join(root, "relay"), pollMs: 1, waitMs: 5, sleep });
  return { code, told: err.join("").includes("ミッションのセッションではない") };
}

/** 置き場が `count` 個ある PC のハートビートを受けたサーバーが、消えたと読む置き場の数。「全部ではない」の印があれば、載っていない置き場を消えたと読まない */
async function unsaidPlaces({ count }: PlacesCombination): Promise<number> {
  const harness = await createHarness({ server: { interval: 60 } });
  try {
    // 1 個目は harness が作る
    for (let n = 2; n <= count; n += 1) await makeContainer(join(harness.root, "nd-relay"), `c${n}`, { dockerId: `d${n}` });
    harness.docker.ps = Array.from({ length: count }, (_, n) => `d${n + 1} running`);
    harness.start();
    const places = () => harness.server.heartbeats.at(-1)?.places;
    await harness.runUntil(() => (places()?.length ?? 0) > 1);
    return harness.server.heartbeats.at(-1)?.places_partial === true ? 0 : count - (places()?.length ?? 0);
  } finally {
    await harness.cleanup();
  }
}

describe("1 台の PC で起きる組み合わせ（nd ランタイム）", () => {
  it.each(PC_COMBINATIONS.map((combination) => [combinationName(combination, "runtime"), combination] as const))("%s", async (_name, combination) => {
    if (combination.kind === "places") return expectOutcome(combination, "runtime", await unsaidPlaces(combination), 0);
    expectOutcome(combination, "runtime", await keptByPhase(combination), combination.phases.map(({ kept }) => [...kept].sort()));
    if (combination.refused !== null) expect(await refusedMessage(combination.refused)).toEqual({ code: 1, told: true });
  });
});
