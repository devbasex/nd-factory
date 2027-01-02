import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DetachChangesUpdateRequest, detachChangesUpdateRequest } from "@nd-factory/contracts/machine-endpoint";
import type { DetachAnswer, DetachChoice } from "@nd-factory/contracts/rows/local/machine-detaches";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFrontDetach } from "../src/detach-front.ts";
import { finishDetach, type RemovalDeps } from "../src/detach.ts";
import { DETACH_LOCK, readDetachRecord, writeDetachRecord } from "../src/detach-record.ts";
import { createStopOrders, readStopMark, startMachine } from "../src/pc-stops.ts";
import { createReserve } from "../src/storage-reserve.ts";
import { A, B, COLLECTOR, type FakeDocker, fakeDocker, FILES, kept, removals, type Row, USERS_OWN, WEB } from "./fixtures/detach-docker.ts";
import { MACHINE_ID } from "./support.ts";

// フロントからの切り離しの PC の側（#3001。docs/nd-factory/detail/pc-stops.md の「フロントからの切り離し」）。サーバーとのやり取りは記録し、Docker は偽にする

const ID = "0193a1b2-0000-7000-8000-000000000001";
const CHANGED: Row = ["repo", "web", "https://github.com/acme/web.git", 2, 1, 0, 0, "d9"];

let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-detach-front-"));
  dir = join(root, "nd-runtime");
  await mkdir(dir);
  await writeFile(join(dir, "device-key.jwk"), "{}");
  await writeFile(join(root, "users-file.txt"), "mine");
  await writeFile(join(root, "nd-runtime.service"), "[Service]");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const exists = async (path: string): Promise<boolean> => await access(path).then(() => true, () => false);

type Listed = Extract<DetachChangesUpdateRequest, { phase: "choosing" }>;

/** 常駐の側。`replyTo` は、送った進みへのサーバーの返事 */
function daemon(docker: FakeDocker, replyTo: (body: DetachChangesUpdateRequest) => "recorded" | "refused" | null = () => "recorded") {
  let now = Date.parse("2026-12-27T03:30:00.000Z");
  const parts = { dir, machineId: MACHINE_ID, docker: docker.runner, now: () => now };
  const rest = { ...parts, collectorName: COLLECTOR, out: () => undefined, wait: async (ms: number) => void (now += ms), reserveReady: async () => true };
  const orders = createStopOrders(rest, () => undefined, () => undefined, () => undefined);
  const sent: { readonly body: DetachChangesUpdateRequest; readonly calls: number }[] = [];
  let settled = 0;
  const front = createFrontDetach({
    ...parts,
    pcName: "Taro's Mac",
    exportRoot: join(root, "nd-factory-export"),
    stop: orders.restAll,
    send: async (body) => {
      sent.push({ body: detachChangesUpdateRequest.parse(body), calls: docker.calls.length });
      return replyTo(body);
    },
    onSettled: () => void (settled += 1),
    log: () => undefined,
  });
  /** 指示を 1 つ受けて、行い終えるまで待つ */
  const receive = async (answers: DetachAnswer[] | null): Promise<void> => {
    const before = settled;
    front.accept({ detach_id: ID, answers });
    while (front.busy() && settled === before) await new Promise((resolve) => setImmediate(resolve));
  };
  const lastList = (): Listed => sent.map(({ body }) => body).filter((body) => body.phase === "choosing").at(-1)!;
  /** 最後に送った一覧を確かめて、順に選んだ答え */
  const answersOf = (...choices: DetachChoice[]): DetachAnswer[] => lastList().changes.map(({ change_id, changes, commits, stashes, digest }, i) => ({ change_id, changes, commits, stashes, digest, choice: choices[i]! }));
  return { rest, sent, receive, lastList, answersOf, phases: () => sent.map(({ body }) => ("problem" in body && body.problem !== null ? `${body.phase}:${body.problem}` : body.phase)), isSettled: () => settled > 0 };
}

const saves = (docker: FakeDocker) => docker.scripts.map(([mode]) => mode);

describe("止めて、一覧を送る", () => {
  it("休ませるのと同じ順で止め終えてから数えて送り、答えが届くまで消さない。Git が動いている間はコンテナを止めない", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [FILES] });
    docker.busyGit(2);
    const pc = daemon(docker);
    await pc.receive(null);

    const at = (match: (args: string[]) => boolean): number => docker.calls.findIndex(match);
    const lastGit = docker.calls.findLastIndex((args) => args.includes("pgrep"));
    expect(docker.calls.filter((args) => args.includes("pgrep"))).toHaveLength(3);
    expect(at(([first, name]) => first === "stop" && name === `nd-${A}`)).toBeGreaterThan(lastGit);
    expect(at(([first]) => first === "run")).toBeGreaterThan(at(([first, name]) => first === "stop" && name === COLLECTOR));
    expect(await readStopMark(dir)).toMatchObject({ kind: "rest", from: "front", phase: "stopped", left: [] });
    expect(pc.lastList().changes).toEqual([
      expect.objectContaining({ session_id: A, repository: "acme/web", kind: "repo", path: "web", choices: ["push", "export", "discard"], changes: 2, commits: 1, stashes: 0 }),
      expect.objectContaining({ session_id: B, kind: "files", choices: ["export", "discard"], changes: 1 }),
    ]);

    // 答えを待つ間、同じ指示が毎回届いても、送り直さず、何も消さない
    await pc.receive(null);
    expect(pc.phases()).toEqual(["choosing"]);
    expect(removals(docker)).toEqual([]);
    expect(pc.isSettled()).toBe(false);
  });

  it("止まったと確かめられないか、件数が上限を超えたら、理由を送って何もしない", async () => {
    const stuck = fakeDocker({ [A]: [WEB] });
    const down = daemon({ ...stuck, runner: async (args, opts) => (args[0] === "stop" ? { code: 1, stdout: "", stderr: "" } : await stuck.runner(args, opts)) });
    await down.receive(null);
    expect(down.phases()).toEqual(["failed:docker_unavailable"]);

    const many = daemon(fakeDocker({ [A]: Array.from({ length: 201 }, (_, i): Row => ["repo", `r${i}`, "", 1, 0, 0, 0, "d"]) }));
    await many.receive(null);
    expect(many.phases()).toEqual(["failed:too_many_changes"]);
    expect(many.sent[0]?.body).toMatchObject({ capacity: { now: 201, limit: 200, unit: "items", reduce: "remove" } });
  });

  it("今の値・上限・減らし方を受けない前の版の API には、理由だけを送り直す", async () => {
    const many = daemon(fakeDocker({ [A]: Array.from({ length: 201 }, (_, i): Row => ["repo", `r${i}`, "", 1, 0, 0, 0, "d"]) }), (body) => ("capacity" in body ? null : "recorded"));
    await many.receive(null);
    expect(many.sent.map(({ body }) => "capacity" in body)).toEqual([true, false]);
    expect(many.sent.at(-1)?.body).toMatchObject({ phase: "failed", problem: "too_many_changes" });
  });
});

describe("答えを受ける", () => {
  /** 一覧を送り終えた常駐 */
  const listed = async (docker: FakeDocker, replyTo?: Parameters<typeof daemon>[1]) => {
    const pc = daemon(docker, replyTo);
    await pc.receive(null);
    return pc;
  };

  it("数え直して同じなら、受けたと返ってから、選んだとおりに残し、消す段へ進む", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [FILES] });
    const pc = await listed(docker);
    const answers = pc.answersOf("push", "export");
    expect(saves(docker)).toEqual([]);
    await pc.receive(answers);

    expect(pc.phases()).toEqual(["choosing", "saving"]);
    expect(docker.scripts.map(([first]) => first)).toEqual(["push", "/work"]);
    expect(pc.isSettled()).toBe(true);
    expect(await readDetachRecord(dir)).toMatchObject({ detach_id: ID, stage: "removing" });
    // 常駐は消さない
    expect(removals(docker)).toEqual([]);
  });

  it.each<[string, (docker: FakeDocker, answers: DetachAnswer[]) => DetachAnswer[]]>([
    ["選んでいないリポジトリがある", (_docker, answers) => answers.slice(1)],
    ["数が変わった", (docker, answers) => ((docker.rows[A] = [["repo", "web", "https://github.com/acme/web.git", 3, 1, 0, 0, "d1"]]), answers)],
    ["数は同じで中身が変わった", (docker, answers) => ((docker.rows[A] = [CHANGED]), answers)],
    ["新しい変更が増えた", (docker, answers) => ((docker.rows[B] = [FILES, WEB]), answers)],
  ])("%s ときは、残さず消さずに一覧を送り直す", async (_name, change) => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [FILES] });
    const pc = await listed(docker);
    await pc.receive(change(docker, pc.answersOf("push", "discard")));
    expect(pc.phases()).toEqual(["choosing", "choosing:changed"]);
    expect([saves(docker), removals(docker), pc.isSettled()]).toEqual([[], [], false]);
  });

  it("残している間に変わったら、消さずに一覧を送り直す", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const pc = await listed(docker, (body) => {
      if (body.phase === "saving") setImmediate(() => void (docker.rows[A] = [CHANGED]));
      return "recorded";
    });
    await pc.receive(pc.answersOf("push"));
    expect(pc.phases()).toEqual(["choosing", "saving", "choosing:changed"]);
    expect([removals(docker), pc.isSettled()]).toEqual([[], false]);
  });

  it("残し始める知らせを断られたら、何も残さず、何も消さない", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const pc = await listed(docker, (body) => (body.phase === "saving" ? "refused" : "recorded"));
    await pc.receive(pc.answersOf("push"));
    expect([saves(docker), removals(docker), pc.isSettled()]).toEqual([[], [], false]);
  });

  it.each<DetachChoice>(["push", "export"])("%s に失敗したら、何も消さずに一覧を送り直す。選び直すと、済んだものは繰り返さない", async (choice) => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [WEB] });
    const pc = await listed(docker);
    docker.failSaves(true);
    await pc.receive(pc.answersOf("discard", choice));
    expect(pc.phases()).toEqual(["choosing", "saving", "choosing:save_failed"]);
    expect([removals(docker), pc.isSettled()]).toEqual([[], false]);

    docker.failSaves(false);
    await pc.receive(pc.answersOf("discard", choice));
    expect(pc.isSettled()).toBe(true);
    expect(saves(docker)).toEqual([choice, choice]);
  });

  it("残している途中に落ちても、起き直した常駐は、済んだ push を繰り返さずに続ける", async () => {
    const docker = fakeDocker({ [A]: [WEB], [B]: [WEB] });
    const before = await listed(docker);
    const answers = before.answersOf("push", "push");
    await before.receive(answers);
    await writeDetachRecord(dir, { ...(await readDetachRecord(dir))!, stage: "saving", settled: (await readDetachRecord(dir))!.settled.slice(0, 1) });
    const again = daemon(docker);
    await again.receive(answers);
    expect(again.isSettled()).toBe(true);
    expect(saves(docker)).toEqual(["push", "push", "push"]);
  });

  it("端末の detach が行っている間は、何もしない", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    await writeFile(join(dir, DETACH_LOCK), String(process.ppid));
    const pc = daemon(docker);
    await pc.receive(null);
    expect([docker.calls, pc.phases()]).toEqual([[], []]);
  });
});

describe("残りを消すプロセス", () => {
  /** 常駐が残し終えて、消す段の控えを書いた PC */
  const settled = async (docker: FakeDocker, choice: DetachChoice = "discard") => {
    const pc = daemon(docker);
    await pc.receive(null);
    await pc.receive(pc.answersOf(...pc.lastList().changes.map(() => choice)));
    const notices: string[] = [];
    const order: string[] = [];
    const deps: RemovalDeps = {
      ...pc.rest,
      exportRoot: join(root, "nd-factory-export"),
      reserve: createReserve({ dir, sizeBytes: 4096 }),
      serviceFile: join(root, "nd-runtime.service"),
      deleteRegistration: async () => (order.push(`delete ${removals(docker).length}`), true),
      // 常駐はここで終わる
      removeService: async () => (order.push("service"), await rm(join(root, "nd-runtime.service"), { force: true }), true),
      restartService: async () => void order.push("restart"),
      notify: async (_title, body) => (notices.push(body), "shown"),
    };
    return { deps, notices, order, pc };
  };

  it("常駐がサービスを消して終わった後も最後まで進み、nd-factory のものが残らず、利用者のものは残る", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const { deps, notices, order } = await settled(docker);
    expect(await deps.reserve.verified()).toBe(false);
    expect(await createReserve({ dir, sizeBytes: 4096 }).create(dir)).toBe("created");
    expect(await finishDetach(deps)).toBe(0);
    // 消す前に登録の解除を頼む
    expect(order).toEqual(["delete 0", "service"]);
    expect(kept(docker)).toEqual(USERS_OWN);
    expect(await readdir(root)).toEqual(["users-file.txt"]);
    expect(notices).toEqual([expect.stringContaining("nd-factory のものは残っていません")]);
  });

  it("サーバーに届かなくても最後まで消し、フロントの所有PC で切り離すよう知らせる", async () => {
    const docker = fakeDocker();
    const { deps, notices } = await settled(docker);
    expect(await finishDetach({ ...deps, deleteRegistration: async () => false })).toBe(0);
    expect(await exists(dir)).toBe(false);
    expect(notices[0]).toContain("フロントの所有PC で");
  });

  it("残ったものがあれば成功とせず、端末の detach を案内する", async () => {
    const docker = fakeDocker();
    docker.containers.get("my-dev")?.volumes.push("nd-relay");
    const { deps, notices } = await settled(docker);
    expect(await finishDetach(deps)).toBe(1);
    expect(notices[0]).toContain("nd-runtime detach");
    expect(notices[0]).toContain("nd-relay");
    expect(await exists(join(dir, "device-key.jwk"))).toBe(true);
  });

  it("消す前に中身が変わっていれば、何も消さずに常駐を起こし直す", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const { deps, order } = await settled(docker);
    docker.rows[A] = [CHANGED];
    expect(await finishDetach(deps)).toBe(1);
    expect(order).toEqual(["restart"]);
    expect(removals(docker)).toEqual([]);
    expect((await readDetachRecord(dir))?.stage).toBe("saving");
  });

  it("PC で戻した後と、控えが無いときは、何も消さない", async () => {
    const docker = fakeDocker({ [A]: [WEB] });
    const { deps, order, pc } = await settled(docker);
    expect(await startMachine({ ...pc.rest, enableService: async () => true })).toBe(0);
    expect(await readDetachRecord(dir)).toBeNull();
    expect(await finishDetach(deps)).toBe(1);
    expect([order, removals(docker)]).toEqual([["restart"], []]);
  });

  it("Docker をまだ呼べなければ、呼べるまで待ってから消す", async () => {
    const docker = fakeDocker();
    const { deps } = await settled(docker);
    let down = 5;
    expect(await finishDetach({ ...deps, docker: async (args, opts) => ((down -= 1) >= 0 ? { code: 1, stdout: "", stderr: "" } : await docker.runner(args, opts)) })).toBe(0);
    expect(kept(docker)).toEqual(USERS_OWN);
  });
});
