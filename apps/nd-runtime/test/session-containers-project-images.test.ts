import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { sessionNames } from "../src/session-containers.ts";
import { readSessionFiles, sessionImageTags } from "../src/session-image.ts";
import { MACHINE_ID } from "./support.ts";
import { bad, COMMIT, fakeDocker, type FakeDocker, NAMES, ok, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, sessionCreates, UNSAVED } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("プロジェクトのイメージ（#1576）", () => {
  const TOOLS = "ARG ND_SESSION_IMAGE\nFROM ${ND_SESSION_IMAGE}\nUSER root\nRUN apt-get install -y postgresql-client\n";
  const NAMES2 = sessionNames(SES2, MACHINE_ID);
  const DAY = 24 * 60 * 60_000;
  const NOW = Date.parse("2026-12-20T00:00:00Z");
  /** 主リポジトリごとの .ndf/session.Dockerfile（無いリポジトリは null）を、session.sh の project-dockerfile で答える偽の Docker。undefined なら読めない */
  const withDockerfiles = (docker: FakeDocker, dockerfiles: Record<string, string | null | undefined>, more: (args: readonly string[]) => CommandResult | null = () => null): CommandRunner => async (args, opts) => {
    const at = args.indexOf("project-dockerfile");
    if (at !== -1) {
      docker.calls.push([...args]);
      const dockerfile = dockerfiles[String(args[at + 1])];
      return dockerfile === undefined ? bad(12, "git clone が失敗しました") : ok(`${JSON.stringify({ commit: COMMIT, dockerfile })}\n`);
    }
    const answered = more(args);
    if (answered === null) return await docker.runner(args, opts);
    docker.calls.push([...args]);
    return answered;
  };
  const projectBuilds = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "build" && String(c[c.indexOf("--tag") + 1]).startsWith("nd-project:"));
  const imageOf = (docker: FakeDocker, container: string) => docker.containers.get(container)?.args.at(-1);
  const labelOf = (docker: FakeDocker, container: string) => docker.containers.get(container)?.labels["dev.nd-factory.project-dockerfile"];
  const common = async () => sessionImageTags(await readSessionFiles()).session;

  it("Dockerfile のあるプロジェクトは、共通のイメージを FROM にして組み立てたイメージで始まり、Dockerfile の無いプロジェクトは共通のイメージで始まる", async () => {
    const docker = fakeDocker();
    const m = manager(docker, { docker: withDockerfiles(docker, { "acme/web": TOOLS, "acme/api": null }) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(await process(m, instruction({ session_id: SES2, repository: "acme/api" }))).toEqual([{ session_id: SES2, generation: 1, kind: "running" }]);
    const [first, finish] = projectBuilds(docker);
    // 1 回目は文脈を持たず、Dockerfile を標準入力で受け、組み立ての引数は共通のイメージのタグだけ
    expect(first?.at(-1)).toBe("-");
    expect(first?.filter((a, i) => first[i - 1] === "--build-arg")).toEqual([`ND_SESSION_IMAGE=${await common()}`]);
    expect(docker.inputs.find((i) => i.args === first || i.args.join(" ") === first?.join(" "))?.input).toBe(TOOLS);
    // 2 回目は仕上げの段を重ね、そのタグからコンテナを作る
    const tag = String(finish?.[finish.indexOf("--tag") + 1]);
    expect(finish).toEqual(expect.arrayContaining(["--build-arg", `PROJECT=${tag}-project`]));
    expect(String(finish?.[finish.indexOf("--file") + 1])).toMatch(/project\.Dockerfile$/);
    // 起動の確かめは、ネットワークを外して打つ
    expect(docker.calls).toContainEqual(expect.arrayContaining(["run", "--rm", "--network", "none", tag]));
    expect(imageOf(docker, NAMES.container)).toBe(tag);
    expect(labelOf(docker, NAMES.container)).toMatch(/^[0-9a-f]{12}$/);
    // ほかのプロジェクトのセッションには入らない
    expect(imageOf(docker, NAMES2.container)).toBe(await common());
    expect(labelOf(docker, NAMES2.container)).toBe("none");
    expect(projectBuilds(docker)).toHaveLength(2);
  });

  it("同じ Dockerfile のイメージは組み立て直さずに使い回す", async () => {
    const docker = fakeDocker();
    const m = manager(docker, { docker: withDockerfiles(docker, { "acme/web": TOOLS, "acme/api": TOOLS }) });
    await process(m, instruction());
    await process(m, instruction({ session_id: SES2, repository: "acme/api" }));
    expect(projectBuilds(docker)).toHaveLength(2);
    expect(imageOf(docker, NAMES2.container)).toBe(imageOf(docker, NAMES.container));
  });

  it("プロジェクトのイメージを組み立てた後も、ビルドキャッシュの片付けまで進む（#2042）", async () => {
    const docker = fakeDocker();
    await process(manager(docker, { docker: withDockerfiles(docker, { "acme/web": TOOLS }) }), instruction());
    const finished = docker.calls.findLastIndex((c) => c[0] === "build");
    expect(docker.calls.slice(finished).some((c) => c[0] === "buildx" && c[1] === "du")).toBe(true);
  });

  it("組み立てに失敗したら、共通のイメージで始め、出力の末尾を伏せ字に通して理由を返す。30 分は組み立て直さない", async () => {
    const docker = fakeDocker();
    let now = NOW;
    const token = `${"ghp_"}${"x".repeat(36)}`;
    const failing = (args: readonly string[]) => (args[0] === "build" && args.at(-1) === "-" ? bad(1, `${Array.from({ length: 30 }, (_, n) => `line ${n}`).join("\n")}\n${token}\nE: Unable to locate package postgresql-client`) : null);
    const m = manager(docker, { now: () => now, docker: withDockerfiles(docker, { "acme/web": TOOLS }, failing) });
    const [report] = await process(m, instruction());
    expect(report).toMatchObject({ kind: "running", project_image: { code: "build_failed" } });
    const text = report?.kind === "running" ? (report.project_image?.text ?? "") : "";
    expect(text.split("\n")).toHaveLength(20);
    expect(text).toContain("E: Unable to locate package postgresql-client");
    expect(text).not.toContain(token);
    expect(imageOf(docker, NAMES.container)).toBe(await common());
    // 会話の案内にも同じ理由を渡す
    expect(docker.inputs.find((i) => i.args.includes("/opt/nd-session/project-image.json"))?.input).toBe(JSON.stringify(report?.kind === "running" ? report.project_image : null));
    now += 29 * 60_000;
    await process(m, instruction({ session_id: SES2 }));
    expect(projectBuilds(docker)).toHaveLength(1);
    now += 2 * 60_000;
    await process(m, instruction({ session_id: SES2, generation: 2 }));
    expect(projectBuilds(docker)).toHaveLength(2);
  });

  it("守りの検査に外れたら、組み立てずに共通のイメージで始め、外れた行と決まりを返す", async () => {
    const docker = fakeDocker();
    const m = manager(docker, { docker: withDockerfiles(docker, { "acme/web": "FROM debian:bookworm\nRUN true\n" }) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running", project_image: { code: "invalid", text: "1: from" } }]);
    expect(projectBuilds(docker)).toEqual([]);
  });

  it("起動の確かめに外れたら、そのイメージを使わずに共通のイメージで始める", async () => {
    const docker = fakeDocker();
    const check = (args: readonly string[]) => (args[0] === "run" && args.includes("--network") && args.at(-1)?.includes("id -un") === true ? bad(1, "claude: not found") : null);
    const m = manager(docker, { docker: withDockerfiles(docker, { "acme/web": TOOLS }, check) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running", project_image: { code: "check_failed", text: "claude: not found" } }]);
    expect(imageOf(docker, NAMES.container)).toBe(await common());
  });

  it("Dockerfile を読めなければ、前に読んだもののイメージがあればそれで始め、無ければ共通のイメージで始めて理由を返す", async () => {
    const docker = fakeDocker();
    const dockerfiles: Record<string, string | null | undefined> = { "acme/web": TOOLS };
    const m = manager(docker, { docker: withDockerfiles(docker, dockerfiles) });
    await process(m, instruction());
    const tag = imageOf(docker, NAMES.container);
    dockerfiles["acme/web"] = undefined;
    expect(await process(m, instruction({ session_id: SES2 }))).toEqual([{ session_id: SES2, generation: 1, kind: "running" }]);
    expect(imageOf(docker, NAMES2.container)).toBe(tag);
    const fresh = fakeDocker();
    expect(await process(manager(fresh, { docker: withDockerfiles(fresh, {}) }), instruction())).toEqual([{ ...DONE, kind: "running", project_image: { code: "unreadable", text: "" } }]);
  });

  it("変えた Dockerfile は、止めたセッションの再開でコンテナを作り直して効かせる。動いているコンテナは作り直さない", async () => {
    const docker = fakeDocker();
    const dockerfiles: Record<string, string | null | undefined> = { "acme/web": null };
    const m = manager(docker, { docker: withDockerfiles(docker, dockerfiles) });
    await process(m, instruction());
    dockerfiles["acme/web"] = TOOLS;
    // 動いているまま始め直しても、作り直さない
    await process(m, instruction({ generation: 2 }));
    expect(sessionCreates(docker)).toHaveLength(1);
    await process(m, instruction({ generation: 3, kind: "stop" }));
    await process(m, instruction({ generation: 4 }));
    expect(sessionCreates(docker)).toHaveLength(2);
    expect(String(imageOf(docker, NAMES.container))).toMatch(/^nd-project:/);
    expect(docker.volumes.has(NAMES.work)).toBe(true);
  });

  it("共通のイメージを組み立て直したら、裏の見回りで、新しい共通のイメージからプロジェクトのイメージを作り直す。前のものは、使うコンテナが無くなってから片付ける", async () => {
    const docker = fakeDocker();
    let now = NOW;
    const m = manager(docker, { now: () => now, docker: withDockerfiles(docker, { "acme/web": TOOLS }) });
    await process(m, instruction());
    const before = String(imageOf(docker, NAMES.container));
    // 共通のイメージが 1 日より古くなり、裏で同じタグのまま組み立て直す（ID が替わる）
    docker.created.set(await common(), new Date(NOW - DAY - 1).toISOString());
    now += 2 * 60 * 60_000;
    await m.prepareImage();
    const rebuilt = projectBuilds(docker).slice(2);
    const after = String(rebuilt[1]?.[rebuilt[1].indexOf("--tag") + 1]);
    expect(rebuilt[0]).toEqual(expect.arrayContaining(["--build-arg", `ND_SESSION_IMAGE=${await common()}`]));
    expect(after).toMatch(/^nd-project:/);
    expect(after).not.toBe(before);
    // 前のものは、停止中を含むコンテナが使っている間は残す
    expect(docker.images.has(before)).toBe(true);
    // 新しいセッションは、作り直したものを組み立てずに使う
    await process(m, instruction({ session_id: SES2 }));
    expect(imageOf(docker, NAMES2.container)).toBe(after);
    expect(projectBuilds(docker)).toHaveLength(4);
    await process(m, instruction({ generation: 2, kind: "delete", confirmed: UNSAVED }));
    now += 2 * 60 * 60_000;
    await m.prepareImage();
    expect(docker.images.has(before)).toBe(false);
    expect(docker.images.has(after)).toBe(true);
  });
});
