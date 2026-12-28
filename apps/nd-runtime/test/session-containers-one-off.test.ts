import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { MACHINE_ID } from "./support.ts";
import { bad, fakeDocker, type Made, NAMES, SES } from "./fixtures/fake-docker.ts";
import { instruction, manager, process } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("ndf設定を読む一時のコンテナ（#752）", () => {
  it("ネットワークもボリュームも渡さない。イメージがまだ無ければ null にして組み立てない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    expect(await m.settingsArgs()).toBeNull();
    expect(docker.calls.some((c) => c[0] === "build")).toBe(false);
    await m.authArgs(["status"], true);
    const args = (await m.settingsArgs())?.("list") ?? [];
    expect(args.slice(0, 3)).toEqual(["run", "--rm", "--init"]);
    expect(args.join(" ")).toContain("--interactive --cap-drop ALL --network none");
    expect(args).not.toContain("--mount");
    expect(args.slice(-4)).toEqual(["bash", "/opt/nd-session/session.sh", "settings", "list"]);
  });
});

describe("ndf設定のリポジトリの変更を Pull Request にする一時のコンテナ（#752）", () => {
  it("GitHub のログインだけを渡し、セッションの作業場所とほかの認証情報は渡さない。イメージがまだ無ければ null にして組み立てない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    expect(await m.settingsPullArgs()).toBeNull();
    expect(docker.calls.some((c) => c[0] === "build")).toBe(false);
    await m.authArgs(["status"], true);
    const args = (await m.settingsPullArgs())?.(["settings-pull", "acme/web", "nd-factory/ndf-settings-1"]) ?? [];
    const mounts = args.filter((_, i) => args[i - 1] === "--mount");
    expect(mounts).toEqual([expect.stringContaining("volume-subpath=gh")]);
    expect(args.join(" ")).toContain("--interactive --cap-drop ALL");
    expect(args.slice(-5)).toEqual(["bash", "/opt/nd-session/session.sh", "settings-pull", "acme/web", "nd-factory/ndf-settings-1"]);
  });
});

describe("Claude アカウントのログインの待ちのコンテナ（#705）", () => {
  it("待ちのコンテナは、認証ボリュームだけをマウントして裏で起動し、期限で自ら終わって消える。1 段目と 2 段目は、そこへ標準入力を渡せる docker exec で打つ", async () => {
    const m = manager(fakeDocker());
    const hold = await m.authHoldArgs("nd-auth-x", 600);
    expect(hold.slice(0, 3)).toEqual(["run", "--rm", "--init"]);
    expect(hold).toEqual(expect.arrayContaining(["--detach", "--name", "nd-auth-x", "--cap-drop", "ALL", "no-new-privileges", "dev.nd-factory.role=auth-hold", `dev.nd-factory.machine=${MACHINE_ID}`]));
    expect(hold.slice(-4)).toEqual(["bash", "/opt/nd-session/session.sh", "hold", "600"]);
    expect(hold).not.toContain("--interactive");
    const sources = hold.flatMap((arg, i) => (arg === "--mount" ? [/src=([^,]+)/.exec(hold[i + 1] ?? "")?.[1]] : []));
    expect(new Set(sources)).toEqual(new Set([NAMES.auth]));
    expect(m.authExecArgs("nd-auth-x", ["login", "claude-code", "main"])).toEqual(["exec", "--interactive", "nd-auth-x", "bash", "/opt/nd-session/session.sh", "login", "claude-code", "main"]);
  });

  it("名前を付けたログインのコンテナには、残りを探して消せるよう、待ちのコンテナと同じ役目のラベルを付ける。状態を読むコンテナには付けない", async () => {
    const m = manager(fakeDocker());
    expect(await m.authArgs(["login", "github"], true, "nd-auth-x")).toEqual(expect.arrayContaining(["--name", "nd-auth-x", "dev.nd-factory.role=auth-hold", `dev.nd-factory.machine=${MACHINE_ID}`]));
    expect(await m.authArgs(["status"], true)).not.toContain("dev.nd-factory.role=auth-hold");
  });

  it("このマシンが残した待ちのコンテナだけを名前で返す。Docker を読めなければ null", async () => {
    const docker = fakeDocker();
    const made = (role: string, machine = MACHINE_ID): Made => ({ running: true, labels: { "dev.nd-factory.machine": machine, "dev.nd-factory.role": role }, args: [] });
    docker.containers.set("nd-auth-a", made("auth-hold"));
    docker.containers.set("nd-auth-other", made("auth-hold", "mch_other"));
    docker.containers.set(NAMES.container, made("session"));
    expect(await manager(docker).authHolds()).toEqual(["nd-auth-a"]);
    const broken: CommandRunner = async (args, opts) => (args[0] === "ps" ? bad(1, "Cannot connect to the Docker daemon") : await docker.runner(args, opts));
    expect(await manager(docker, { docker: broken }).authHolds()).toBeNull();
  });
});

describe("再開用のコピーをまとめる一時のコンテナ（#2292）", () => {
  it("止まったセッションの作業場所と、会話ログの自分の分だけを、読むだけでマウントする。外とつながらず、認証情報を渡さない", async () => {
    const docker = fakeDocker();
    const m = manager(docker);
    expect(await m.carryArgs(SES, 1_800)).toBeNull();
    await process(m, instruction());
    // 動いている間は、書きかけを写さない
    expect(await m.carryArgs(SES, 1_800)).toBeNull();
    await process(m, instruction({ kind: "stop", generation: 2 }));

    const args = (await m.carryArgs(SES, 1_800)) ?? [];
    expect(args).toEqual(expect.arrayContaining(["--detach", "--name", NAMES.carry, "--cap-drop", "ALL", "--network", "none", "dev.nd-factory.role=carry"]));
    expect(args.slice(-4)).toEqual(["bash", "/opt/nd-session/session.sh", "hold", "1800"]);
    const mounts = args.filter((_, i) => args[i - 1] === "--mount");
    expect(mounts).toEqual([expect.stringMatching(new RegExp(`src=${NAMES.work},.*readonly`)), expect.stringMatching(new RegExp(`src=nd-relay,.*volume-subpath=${SES},readonly`))]);
  });

  it("指示を行う前に、作りかけのコピーを捨てる", async () => {
    const docker = fakeDocker();
    const seen: unknown[] = [];
    const m = manager(docker, { releaseCarry: async (id: string) => void seen.push([id, docker.containers.has(NAMES.container)]) });
    await process(m, instruction());
    expect(seen).toEqual([[SES, false]]);
  });
});
