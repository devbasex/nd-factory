import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sessionNames } from "../src/session-containers.ts";
import { MACHINE_ID } from "./support.ts";
import { fakeDocker, type Made, NAMES, ok, SES, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("PC のストレージ（#1761。docs/nd-factory/disk-space.md の「溜まる元を絞る」「段階と動き」）", () => {
  it("サイドカーの Docker に、ビルドキャッシュを 10 GB に保つ設定を、起こす前に作業場所へ置いて渡す", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const released: string[] = [];
    await process(manager(docker, { beforeSidecar: async (id: string) => void released.push(id) }), instruction());
    const { args } = docker.containers.get(NAMES.sidecar) as Made;
    expect(args).toContain("--config-file=/work/.nd/run/docker-daemon.json");
    const placed = docker.inputs.find((i) => i.args.includes("/work/.nd/run/docker-daemon.json"));
    expect(JSON.parse(placed?.input ?? "{}")).toEqual({ builder: { gc: { enabled: true, defaultMaxUsedSpace: "10GB" } } });
    // 置き場はセッションの利用者のものなので、能力の無い 0 番でなく、その利用者で置く（#1886）
    expect(placed?.args).toEqual(expect.arrayContaining(["--user", "node", NAMES.container]));
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
    // 片付けの一時のサイドカーを止めてから、本物を起こす
    expect(released).toEqual([SES]);
  });

  it("サイドカーの設定を置けなければ、サイドカーの段階の失敗として、書けなかった理由を添えて知らせる（#1886）", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    docker.workDenied.add("node");
    const [failed] = await process(manager(docker), instruction());
    expect(failed).toMatchObject({ kind: "failed", step: "sidecar", problem: { code: "container_failed" } });
    expect((failed as { problem: { text: string } }).problem.text).toContain("Permission denied");
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(false);
  });

  it("設定を置けずに作っただけで残ったサイドカーは、更新の後に始め直すと、そのまま起きる（#1886）", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    // 前の版は能力の無い 0 番で置こうとして失敗し、サイドカーを Created のまま残した
    docker.workDenied.add("node");
    const m = manager(docker);
    await process(m, instruction());
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(false);
    docker.workDenied.delete("node");
    docker.calls.length = 0;
    expect(await process(m, instruction({ generation: 2 }))).toMatchObject([{ kind: "running" }]);
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
    expect(docker.calls).not.toContainEqual(["rm", "--force", NAMES.sidecar]);
  });

  it("設定の前に作った止まっているサイドカーは、次に始めるときに作り直す。中で取ったイメージのボリュームは残す", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const m = manager(docker);
    await process(m, instruction());
    await process(m, instruction({ kind: "stop", generation: 2 }));
    const old = docker.containers.get(NAMES.sidecar) as Made;
    delete old.labels["dev.nd-factory.docker-config"];
    docker.calls.length = 0;
    await process(m, instruction({ generation: 3 }));
    expect(docker.calls).toContainEqual(["rm", "--force", NAMES.sidecar]);
    expect(docker.containers.get(NAMES.sidecar)?.args).toContain("--config-file=/work/.nd/run/docker-daemon.json");
    expect(docker.volumes.has(NAMES.images)).toBe(true);
  });

  it("止まっていたセッションを始め直すと、Claude Code を起こす前に /tmp の前の残りを消す。動いているセッションの /tmp には触れない", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "nd-runtime-tmp-"));
    try {
      const docker = fakeDocker();
      // コンテナの /tmp の代わりに一時のディレクトリで、本物の手順を打つ
      docker.clearTmp = (script) => {
        const done = spawnSync("sh", ["-c", script.replaceAll("/tmp", tmp)], { encoding: "utf8" });
        return { code: done.status ?? 1, stdout: done.stdout, stderr: done.stderr };
      };
      const m = manager(docker);
      await process(m, instruction()); // 作ったばかりのコンテナ
      await process(m, instruction({ generation: 2 })); // 動いているまま始め直す
      expect(docker.calls.filter((c) => String(c[4]).includes("find /tmp"))).toEqual([]);
      await process(m, instruction({ kind: "stop", generation: 3 }));
      await mkdir(join(tmp, "build", "cache"), { recursive: true });
      await writeFile(join(tmp, "build", "cache", "big.bin"), "x".repeat(1024));
      await writeFile(join(tmp, ".hidden"), "x");
      docker.calls.length = 0;
      expect(await process(m, instruction({ generation: 4 }))).toEqual([{ ...DONE, generation: 4, kind: "running" }]);
      expect(await readdir(tmp)).toEqual([]);
      const cleared = docker.calls.findIndex((c) => String(c[4]).includes("find /tmp"));
      expect(cleared).toBeGreaterThan(docker.calls.findIndex((c) => c[0] === "start" && c[1] === NAMES.container));
      expect(cleared).toBeLessThan(docker.calls.findIndex((c) => c.includes("/opt/nd-session/session.sh") && c.includes("start")));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("/tmp に消せないものが残っても、件数と量を残して始める", async () => {
    const docker = fakeDocker();
    const left: [string, number, number][] = [];
    const m = manager(docker, { onTmpNotCleared: (id: string, count: number, kb: number) => void left.push([id, count, kb]) });
    await process(m, instruction());
    await process(m, instruction({ kind: "stop", generation: 2 }));
    docker.clearTmp = () => ok("3 2048\n");
    expect(await process(m, instruction({ generation: 3 }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
    expect(left).toEqual([[SES, 3, 2048]]);
  });

  it("停止の段階の間は新しいセッションも再開も断り、空きが戻ればまた始められる。動いているコンテナは止めない", async () => {
    const docker = fakeDocker();
    let stopped = false;
    const m = manager(docker, { startsStopped: () => stopped });
    await process(m, instruction());
    stopped = true;
    expect(await process(m, instruction({ session_id: SES2 }))).toMatchObject([{ session_id: SES2, kind: "failed", problem: { code: "storage_low" } }]);
    expect(docker.containers.has(sessionNames(SES2, MACHINE_ID).container)).toBe(false);
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
    stopped = false;
    expect(await process(m, instruction({ session_id: SES2, generation: 2 }))).toEqual([{ session_id: SES2, generation: 2, kind: "running" }]);
  });

  const CAPACITY = { now: 435.1, limit: 435, unit: "GB", reduce: "remove" } as const;
  describe.each([
    ["storage_low", "停止の段階", { startsStopped: () => true }],
    ["storage_reserving", "予備タンクを確かめる前", { containersAllowed: () => false }],
  ] as const)("%s（%s）で始められないとき（#4264）", (code, _name, stopped) => {
    const problemOf = async (over: object): Promise<unknown> => {
      const [report] = await process(manager(fakeDocker(), { ...stopped, ...over }), instruction());
      return report?.kind === "failed" ? report.problem : report;
    };

    it("待っても通らなければ、今の値・上限・減らし方を知らせに載せる", async () => {
      expect(await problemOf({ startLimit: async () => ({ capacity: CAPACITY }) })).toEqual({ code, text: "", capacity: CAPACITY });
    });

    it("待てば空くなら、待てばよいことを知らせに載せる", async () => {
      expect(await problemOf({ startLimit: async (given: string) => (given === code ? { waiting: true } : null) })).toEqual({ code, text: "", waiting: true });
    });

    it("判定を読めなければ、前の版と同じ形で知らせ、落ちたときは記録に残す", async () => {
      const problems: string[] = [];
      expect(await problemOf({ startLimit: async () => null })).toEqual({ code, text: "" });
      expect(await problemOf({ startLimit: async () => await Promise.reject(new Error("測れない")), onProblem: (reason: string) => void problems.push(reason) })).toEqual({ code, text: "" });
      expect(problems).toEqual(["start_limit_unread"]);
    });
  });

  it("ストレージの上限でない失敗には、待ちも上限の値も載せない", async () => {
    const [report] = await process(manager(fakeDocker(), { startLimit: async () => ({ waiting: true }) }), instruction({ carry: true }));
    expect(report).toMatchObject({ kind: "failed", problem: { code: "carry_failed" } });
    expect(report).not.toHaveProperty("problem.waiting");
  });
});
