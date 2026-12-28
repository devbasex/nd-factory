import { describe, expect, it, vi } from "vitest";
import type { SessionManager } from "../src/session-containers.ts";
import { bad, fakeDocker, type FakeDocker, ok, SES } from "./fixtures/fake-docker.ts";
import { instruction, manager, process } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("始める・停止・再開・削除", () => {
  describe("待機モード（#1568）", () => {
    const AT = "2026-12-21T01:00:00.000Z";
    const scriptCalls = (docker: FakeDocker, name: string) => docker.calls.filter((c) => c[0] === "exec" && c.at(-1) === name);
    const standbyOf = async (m: SessionManager) => (await m.state()).sessions?.find((s) => s.session_id === SES);
    const settle = async () => await new Promise((resolve) => setTimeout(resolve, 0));

    it("入れたら入った時刻を載せ、人が文を送るか答えると戻して null を載せる。戻す手順はコンテナもオーガナイザーの会話も起動し直さない", async () => {
      const docker = fakeDocker();
      docker.scripts["standby"] = ok(`standby_at: ${AT}\nleft: {"unpushed":[],"runs":[]}\n`);
      const reported: string[] = [];
      const m = manager(docker, { onReport: () => reported.push("report") });
      await process(m, instruction());
      // 確かめる前は載せない（サーバーが前の値を残す）
      expect(await standbyOf(m)).toEqual({ session_id: SES, state: "running" });
      m.standby(SES);
      await vi.waitFor(async () => expect(await standbyOf(m)).toEqual({ session_id: SES, state: "running", standby_at: AT }));
      expect(reported).toContain("report");
      // 入っている間は重ねない
      m.standby(SES);
      await settle();
      expect(scriptCalls(docker, "standby")).toHaveLength(1);

      const started = docker.calls.filter((c) => c[0] === "start" || c[0] === "stop").length;
      m.wake(SES);
      await vi.waitFor(async () => expect((await standbyOf(m))?.standby_at).toBeNull());
      expect(scriptCalls(docker, "wake")).toHaveLength(1);
      expect(docker.calls.filter((c) => c[0] === "start" || c[0] === "stop")).toHaveLength(started);
      // 待機モードでなければ、戻す手順を打たない
      m.wake(SES);
      await settle();
      expect(scriptCalls(docker, "wake")).toHaveLength(1);
    });

    it("待機モードの間は、ハートビートのバトラーの手順が印を見て立て直さず、その時刻を知らせる。nd ランタイムを起動し直した後も、そこで待機モードと分かる", async () => {
      const docker = fakeDocker();
      docker.scripts["butler"] = ok(`standby_at: ${AT}\n`);
      const m = manager(docker);
      await process(m, instruction());
      m.keepButlers([{ session_id: SES, state: "running" }]);
      await vi.waitFor(async () => expect((await standbyOf(m))?.standby_at).toBe(AT));
      // 待機モードのセッションへの文は、戻す手順を打つ
      m.wake(SES);
      await vi.waitFor(() => expect(scriptCalls(docker, "wake")).toHaveLength(1));
    });

    it("手順が入る条件を満たさない（3）と返したら、入らず、記録にも残さない", async () => {
      const docker = fakeDocker();
      const problems: string[] = [];
      docker.scripts["standby"] = bad(3, "");
      const m = manager(docker, { onProblem: (reason: string) => problems.push(reason) });
      await process(m, instruction());
      m.standby(SES);
      await vi.waitFor(() => expect(scriptCalls(docker, "standby")).toHaveLength(1));
      await settle();
      expect((await standbyOf(m))?.standby_at).toBeUndefined();
      expect(problems).toEqual([]);
    });

    it("戻せなければ、次のハートビートでバトラーの手順の代わりに戻す手順を打ち直し、3 回続けて失敗したら記録に残す", async () => {
      const docker = fakeDocker();
      const problems: string[] = [];
      let fail = true;
      docker.scripts["standby"] = ok(`standby_at: ${AT}\n`);
      docker.scripts["wake"] = () => (fail ? bad(14, "計画を起こせない") : ok());
      const m = manager(docker, { onProblem: (reason: string) => problems.push(reason) });
      await process(m, instruction());
      m.standby(SES);
      await vi.waitFor(async () => expect((await standbyOf(m))?.standby_at).toBe(AT));
      m.wake(SES);
      await vi.waitFor(() => expect(scriptCalls(docker, "wake")).toHaveLength(1));
      await settle();
      const running = [{ session_id: SES, state: "running" as const }];
      m.keepButlers(running);
      await vi.waitFor(() => expect(scriptCalls(docker, "wake")).toHaveLength(2));
      await settle();
      expect(problems).toEqual([]);
      m.keepButlers(running);
      await vi.waitFor(() => expect(problems).toEqual(["session_standby_not_woken"]));
      expect(scriptCalls(docker, "butler")).toHaveLength(0);
      // 文と答えは止めないので、待機モードのまま次に打ち直す
      expect((await standbyOf(m))?.standby_at).toBe(AT);
      fail = false;
      m.keepButlers(running);
      await vi.waitFor(async () => expect((await standbyOf(m))?.standby_at).toBeNull());
    });
  });
});
