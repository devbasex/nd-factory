import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { buildStepIn, buildSteps, type ImageProgress, isImageFailure } from "../src/session-containers.ts";
import { COLLECTOR_IMAGE, readSessionFiles, type SessionFiles, sessionImageTags, SIDECAR_IMAGE } from "../src/session-image.ts";
import { bad, fakeDocker, type FakeDocker, NAMES, ok, SES2 } from "./fixtures/fake-docker.ts";
import { DONE, instruction, manager, process, sessionCreates } from "./fixtures/session-containers.ts";
import { useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

describe("イメージの用意の進み具合と、裏での用意（#691）", () => {
  it("Dockerfile の最後の段の段数を数え、組み立ての出力から今の段を拾う。名前の付いた段の行は数えない", () => {
    expect(buildSteps("FROM a AS x\nRUN x\nFROM b\nARG V\nRUN y \\\n  && z\nCOPY --from=x /a /b\nUSER n\nWORKDIR /w\n")).toBe(4);
    expect(buildStepIn("#4 [docker 1/1] FROM docker\n#6 [2/5] RUN apt-get update\n#7 [3/5] COPY a b\n")).toBe(3);
    expect(buildStepIn("Step 4/6 : RUN npm install\n")).toBe(4);
    expect(buildStepIn("#4 [docker 1/1] FROM docker\n")).toBeNull();
  });

  /** 組み立ての出力を流し、`release` を呼ぶまで終わらない偽の Docker。`layer` は、層の組み立てが出力を流し終えたら解ける */
  const slowBuild = (docker: FakeDocker) => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached = (): void => undefined;
    const layer = new Promise<void>((resolve) => (reached = resolve));
    const runner: CommandRunner = async (args, opts) => {
      if (args[0] === "build") {
        const base = args.some((a) => a.endsWith("base.Dockerfile"));
        opts?.onOutput?.(base ? "#5 [2/6] RUN apt-get update\n" : "#9 [3/7] RUN npm install -g\n");
        if (!base) {
          reached();
          await gate;
        }
      }
      return await docker.runner(args, opts);
    };
    return { runner, release, layer };
  };

  it("組み立ての途中で裏の用意と別のログインが加わっても、組み立ては 1 つのままで、段は戻らずに進み、後から待った方にも今の段を渡す", async () => {
    const docker = fakeDocker();
    const { runner, release, layer } = slowBuild(docker);
    const m = manager(docker, { docker: runner });
    const first: ImageProgress[] = [];
    const started = m.authArgs(["login", "github"], true, "nd-auth-x", (p) => first.push(p));
    await layer;
    m.prepareImage();
    // ダイアログを開き直したように、別のログインが途中から待つ
    const later: ImageProgress[] = [];
    let joined: Promise<string[] | null> = Promise.resolve(null);
    // 組み立てが終わる前に、今の段が渡るのを待つ
    await new Promise<void>((resolve) => {
      joined = m.authArgs(["login", "codex"], true, "nd-auth-y", (p) => {
        later.push(p);
        resolve();
      });
    });
    release();
    expect(await started).toContain("github");
    expect(await joined).toContain("codex");
    // 土台の 6 段と層の 7 段。土台の 2 段目に入ったら 1 段、層の 3 段目に入ったら土台の 6 段と層の 2 段が済んでいる
    expect(first).toEqual([
      { step: 0, total: 13 },
      { step: 1, total: 13 },
      { step: 8, total: 13 },
    ]);
    // 途中から待ったログインにも、今の段をすぐ渡す
    expect(later).toEqual([{ step: 8, total: 13 }]);
    expect(docker.calls.filter((c) => c[0] === "build")).toHaveLength(2);
  });

  it("組み立てに失敗したら、初回の準備の失敗と分かる形で投げる", async () => {
    const docker = fakeDocker();
    const runner: CommandRunner = async (args, opts) => (args[0] === "build" ? bad(1, "failed to solve") : await docker.runner(args, opts));
    const error = await manager(docker, { docker: runner }).authArgs(["login", "github"], true).catch((e: unknown) => e);
    expect(isImageFailure(error)).toBe(true);
  });

  it("Docker を使えなければ、裏での用意は何も組み立てない", async () => {
    const docker = fakeDocker();
    docker.version = "";
    const problems: string[] = [];
    await new Promise<void>((resolve) => {
      const onProblem = (reason: string): void => {
        problems.push(reason);
        resolve();
      };
      manager(docker, { onProblem }).prepareImage();
    });
    expect(docker.calls.filter((c) => c[0] === "build")).toEqual([]);
    expect(problems).toEqual(["image_prepare_failed"]);
  });
});

describe("反映のパイプラインが置いたイメージを取る（#1263）", () => {
  const REPOSITORY = "public.ecr.aws/example/nd-session";
  const DIGEST = `sha256:${"a".repeat(64)}`;
  const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;
  const builds = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "build");
  /** 置き場のイメージを取った回。収集コンテナとサイドカーの最新を取る回は数えない */
  const pulls = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "pull" && c[1] !== COLLECTOR_IMAGE && c[1] !== SIDECAR_IMAGE);
  /** 今の層のタグ（`nd-session:<要約値>`）と、それと同じ中身で置いたイメージの名前 */
  const current = async () => {
    const { session } = sessionImageTags(await readSessionFiles());
    return { session, published: `${REPOSITORY}:${session.slice(session.indexOf(":") + 1)}@${DIGEST}` };
  };
  /**
   * 置き場を持つ偽の Docker。`pull` は置き場の結果 `pulled` を返し、取れたらダイジェストの名前でイメージを足す。
   * `image inspect --format` は、取ったイメージのダイジェスト `digests` を返す。組み立ての出力は、土台と層の段を 1 つずつ流す
   */
  const withRegistry = (docker: FakeDocker, pulled: CommandResult, digests: readonly string[] = [`${REPOSITORY}@${DIGEST}`]): CommandRunner => async (args, opts) => {
    const [first, second, third] = args as [string, string, string];
    docker.calls.push([...args]);
    if (first === "pull" && second !== COLLECTOR_IMAGE && second !== SIDECAR_IMAGE) {
      if (pulled.code === 0) docker.images.add(second);
      return pulled;
    }
    if (first === "image" && second === "inspect" && third === "--format") return docker.images.has(String(args.at(-1))) ? ok(JSON.stringify(digests)) : bad(1, "No such image");
    if (first === "tag") {
      docker.images.add(third);
      return ok();
    }
    docker.calls.pop();
    if (first === "build") opts?.onOutput?.(args.some((a) => a.endsWith("base.Dockerfile")) ? "#5 [2/6] RUN apt-get update\n" : "#9 [3/7] RUN npm install -g\n");
    return await docker.runner(args, opts);
  };

  it("nd ランタイムに書いたイメージを、ダイジェストで固定して取り、組み立てずにそのイメージからセッションを始める", async () => {
    const docker = fakeDocker();
    const { session, published } = await current();
    const problems: string[] = [];
    const m = manager(docker, { docker: withRegistry(docker, ok()), published, onProblem: (reason: string) => problems.push(reason) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(pulls(docker)).toEqual([["pull", `${REPOSITORY}@${DIGEST}`]]);
    expect(builds(docker)).toEqual([]);
    expect(sessionCreates(docker)[0]?.at(-1)).toBe(session);
    // ダイジェストの名前は外し、層のタグだけで残す（前の版の片付けが、同じ名前で見分ける）
    expect([...docker.images]).toEqual([session]);
    expect(problems).toEqual([]);
  });

  it("取ったイメージがあれば、次のセッションでは取り直さない", async () => {
    const docker = fakeDocker();
    const { published } = await current();
    const m = manager(docker, { docker: withRegistry(docker, ok()), published });
    await process(m, instruction(), instruction({ session_id: SES2 }));
    expect(pulls(docker)).toHaveLength(1);
    expect(builds(docker)).toEqual([]);
  });

  it("置き場から取れなければ、今までどおり組み立てて始め、組み立ての段の進み具合を知らせる", async () => {
    const docker = fakeDocker();
    const { session, published } = await current();
    const problems: string[] = [];
    const m = manager(docker, { docker: withRegistry(docker, bad(1, "toomanyrequests")), published, onProblem: (reason: string) => problems.push(reason) });
    const seen: ImageProgress[] = [];
    expect(await m.authArgs(["status"], true, undefined, (p) => seen.push(p))).not.toBeNull();
    // 取る間は段の数が分からない。組み立てに戻ってからは、取らないときと同じく土台の 6 段と層の 7 段を数える
    expect(seen).toEqual([
      { step: null, total: null },
      { step: 0, total: 13 },
      { step: 1, total: 13 },
      { step: 8, total: 13 },
    ]);
    expect(builds(docker).map((c) => c[c.indexOf("--tag") + 1])).toEqual([expect.stringMatching(/^nd-session-base:/), session]);
    expect(problems).toEqual(["session_image_pull_failed"]);
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
  });

  it("取ったイメージのダイジェストが書いたものと違えば使わず、取ったものを外して組み立てる", async () => {
    const docker = fakeDocker();
    const { session, published } = await current();
    const problems: string[] = [];
    const m = manager(docker, { docker: withRegistry(docker, ok(), [`${REPOSITORY}@${OTHER_DIGEST}`]), published, onProblem: (reason: string) => problems.push(reason) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(docker.calls.some((c) => c[0] === "tag")).toBe(false);
    expect(docker.images.has(`${REPOSITORY}@${DIGEST}`)).toBe(false);
    expect(builds(docker)).toHaveLength(2);
    expect(sessionCreates(docker)[0]?.at(-1)).toBe(session);
    expect(problems).toEqual(["session_image_digest_mismatch"]);
  });

  it.each([
    ["中身の要約値が今の層と違う", `${REPOSITORY}:0123456789ab@${DIGEST}`],
    ["ダイジェストで固定していない", `${REPOSITORY}:latest`],
  ])("%s名前は取らずに組み立てる", async (_name, published) => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const m = manager(docker, { docker: withRegistry(docker, ok()), published, onProblem: (reason: string) => problems.push(reason) });
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(pulls(docker)).toEqual([]);
    expect(builds(docker)).toHaveLength(2);
    expect(problems).toEqual(["session_image_not_published"]);
  });

  it("置き場を持たない設置では、取らずに組み立てる", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    expect(await process(manager(docker, { docker: withRegistry(docker, ok()), published: null, onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(pulls(docker)).toEqual([]);
    expect(builds(docker)).toHaveLength(2);
    expect(problems).toEqual([]);
  });

  it("クラウドの CLI の要るセッションも、置き場から取った層のままコンテナを作り、何も組み立てない（#1440）", async () => {
    const docker = fakeDocker();
    const { session, published } = await current();
    const m = manager(docker, { docker: withRegistry(docker, ok()), published });
    expect(await process(m, instruction({ secrets: true, clis: ["aws"] }))).toEqual([{ ...DONE, kind: "running" }]);
    expect(builds(docker)).toEqual([]);
    expect(sessionCreates(docker)[0]?.at(-1)).toBe(session);
  });
});

describe("使われなくなったイメージの片付け（#963）", () => {
  const OLD = ["nd-session-base:0123456789ab", "nd-session:0123456789ab", "nd-session:0123456789ab-aws-0123456789ab"];
  const OTHERS = ["acme/web:latest", "nd-session-extra:1", "acme/nd-session:1", "node:24-alpine"];
  const rmis = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "rmi").flatMap((c) => c.slice(1));
  /** nd ランタイムを更新したように、層の中身（コンテナの中の手順）を替える。セッションのイメージのタグが替わる */
  const update = async (): Promise<SessionFiles> => {
    const files = await readSessionFiles();
    return { ...files, "session.sh": `${files["session.sh"]}\n# 次の版` };
  };

  it("用意が済んだら、前の版の nd-session と nd-session-base（前の版が CLI を重ねたものを含む）を消し、今の版は残す", async () => {
    const docker = fakeDocker();
    for (const tag of OLD) docker.images.add(tag);
    await manager(docker).prepareImage();
    expect(rmis(docker).sort()).toEqual([...OLD].sort());
    expect([...docker.images].sort()).toEqual(docker.calls.filter((c) => c[0] === "build").map((c) => String(c[c.indexOf("--tag") + 1])).sort());
  });

  it("停止中のコンテナが使う前の版のイメージは残し、更新の後もそのセッションを同じコンテナで再開できる", async () => {
    const docker = fakeDocker();
    const before = manager(docker);
    await process(before, instruction({ clis: ["aws"], secrets: true }));
    await process(before, instruction({ generation: 2, kind: "stop" }));
    const used = String(docker.containers.get(NAMES.container)?.args.at(-1));
    const after = manager(docker, { files: await update() });
    await after.prepareImage();
    expect(docker.images.has(used)).toBe(true);
    // 土台は今の版と同じなので残る
    expect(rmis(docker)).toEqual([]);
    expect(await process(after, instruction({ generation: 3, clis: ["aws"], secrets: true }))).toEqual([{ ...DONE, generation: 3, kind: "running" }]);
    expect(sessionCreates(docker)).toHaveLength(1);
    expect(docker.containers.get(NAMES.container)?.running).toBe(true);
  });

  it("nd ランタイムが付けた名前でないイメージには docker rmi を打たない", async () => {
    const docker = fakeDocker();
    for (const tag of [...OLD, ...OTHERS]) docker.images.add(tag);
    await manager(docker).prepareImage();
    for (const tag of rmis(docker)) expect(tag).toMatch(/^nd-session(?:-base)?:/);
    for (const tag of OTHERS) expect(docker.images.has(tag), tag).toBe(true);
  });

  it("消すのに失敗しても、理由を残し、用意は済んだことにして更新を待たせず、セッションを始められる", async () => {
    const docker = fakeDocker();
    for (const tag of OLD) docker.images.add(tag);
    const broken: CommandRunner = async (args, opts) => (args[0] === "rmi" ? bad(1, "conflict: unable to remove repository reference") : docker.runner(args, opts));
    const problems: string[] = [];
    const m = manager(docker, { docker: broken, onProblem: (reason: string) => problems.push(reason) });
    await m.prepareImage();
    expect(problems).toEqual(["image_prune_failed"]);
    // 更新は busy でなくなるのを待つ
    expect(m.busy()).toBe(false);
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
  });
});

describe("ツールとイメージは版を固定せず、最新を使う（#1363）", () => {
  const builds = (docker: FakeDocker) => docker.calls.filter((c) => c[0] === "build");
  const DAY = 24 * 60 * 60_000;
  const NOW = Date.parse("2026-12-19T00:00:00Z");
  /** 用意の済んだイメージを、`age` だけ前に組み立てたものにする */
  const prepared = async (docker: FakeDocker, age: number) => {
    const tags = sessionImageTags(await readSessionFiles());
    for (const tag of [tags.base, tags.session]) {
      docker.images.add(tag);
      docker.created.set(tag, new Date(NOW - age).toISOString());
    }
    return tags;
  };

  it("組み立ててから 1 日が過ぎたセッションのイメージは、裏で土台から最新を取り直し、前の層を使い回さずに組み立て直す", async () => {
    const docker = fakeDocker();
    const tags = await prepared(docker, DAY + 1);
    await manager(docker, { now: () => NOW }).prepareImage();
    const [base, session] = builds(docker);
    expect(base).toEqual(expect.arrayContaining(["--tag", tags.base, "--pull", "--no-cache", "--label", "dev.nd-factory.session-image=1"]));
    expect(session).toEqual(expect.arrayContaining(["--tag", tags.session, "--no-cache", "--label", "dev.nd-factory.session-image=1"]));
    // 層の FROM は手元の土台なので、置き場へ取りに行かない
    expect(session).not.toContain("--pull");
  });

  /** 組み立てるたびに、ビルドキャッシュの記録と履歴を 1 つずつ残す Docker。`caches` は残っている記録、`users` は利用者の組み立ての記録 */
  const withBuildCache = (docker: FakeDocker, fail: (args: readonly string[]) => boolean = () => false) => {
    const builds = [{ id: "users", own: false }];
    const caches = new Set(["users"]);
    const time = (n: number) => `10:${String(n).padStart(2, "0")}`;
    const runner: CommandRunner = async (args, opts) => {
      if (args[0] === "build") {
        const id = `own${builds.length}`;
        builds.push({ id, own: args.includes("dev.nd-factory.session-image=1") });
        caches.add(id);
        return fail(args) ? bad(1, "failed to solve") : await docker.runner(args, opts);
      }
      if (args[0] !== "buildx") return await docker.runner(args, opts);
      if (args[1] === "du") return ok([...caches].map((id) => `ID: ${id}\nCreated at: 2026-12-19 ${time(builds.findIndex((b) => b.id === id))}:30 +0000 UTC\n`).join("\n"));
      if (args[2] === "ls") return ok(builds.map((b) => b.id).join("\n"));
      if (args[2] === "inspect") {
        const n = builds.findIndex((b) => b.id === args.at(-1));
        return ok(JSON.stringify({ StartedAt: `2026-12-19T${time(n)}:01Z`, CompletedAt: `2026-12-19T${time(n)}:59Z`, ...(builds[n]?.own === true ? { Labels: [{ Name: "dev.nd-factory.session-image", Value: "1" }] } : {}) }));
      }
      const pattern = new RegExp(String(args.at(-1)).replace("id~=", ""));
      for (const id of [...caches]) if (pattern.test(id)) caches.delete(id);
      return ok();
    };
    return { runner, caches, builds };
  };

  it("組み立て直しを繰り返しても、組み立てのビルドキャッシュは PC の Docker に残らず、利用者の分は残る（#2042）", async () => {
    const docker = fakeDocker();
    const { runner, caches, builds: built } = withBuildCache(docker);
    let now = NOW;
    const problems: string[] = [];
    const m = manager(docker, { docker: runner, now: () => now, onProblem: (reason: string) => problems.push(reason) });
    for (let day = 0; day < 3; day += 1) {
      await m.prepareImage();
      expect([...caches]).toEqual(["users"]);
      for (const tag of docker.images) docker.created.set(tag, new Date(now).toISOString());
      now += DAY;
    }
    // 初めの組み立てと、2 回の組み立て直し（土台と層）
    expect(built.filter((b) => b.own)).toHaveLength(6);
    expect(problems).toEqual([]);
  });

  it("組み立てに失敗しても、途中までのビルドキャッシュを残さない（#2042）", async () => {
    const docker = fakeDocker();
    const { runner, caches } = withBuildCache(docker, (args) => args.some((a) => a.startsWith("nd-session:")));
    await manager(docker, { docker: runner }).prepareImage();
    expect([...caches]).toEqual(["users"]);
  });

  it("ビルドキャッシュを片付けられなくても、組み立てたイメージでセッションを始め、理由を残す（#2042）", async () => {
    const docker = fakeDocker();
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args[0] === "buildx" ? bad(1, "unknown command: docker buildx") : await docker.runner(args, opts));
    expect(await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["build_cache_not_dropped"]);
  });

  it("組み立ててから 1 日に満たなければ組み立て直さず、済んだ後は 1 時間ごとに古さを確かめ直す", async () => {
    const docker = fakeDocker();
    await prepared(docker, DAY - 60 * 60_000 + 1);
    let now = NOW;
    const m = manager(docker, { now: () => now });
    await m.prepareImage();
    expect(builds(docker)).toEqual([]);
    now += 30 * 60_000;
    await m.prepareImage();
    expect(builds(docker)).toEqual([]);
    now += 30 * 60_000;
    await m.prepareImage();
    expect(builds(docker)).toHaveLength(2);
  });

  it("組み立て直す間も、始めるセッションは今のイメージを待たずに使う。組み立て直せなくても記録に残すだけにする", async () => {
    const docker = fakeDocker();
    const tags = await prepared(docker, DAY + 1);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const runner: CommandRunner = async (args, opts) => (args[0] === "build" ? (await gate, bad(1, "could not resolve host")) : await docker.runner(args, opts));
    const problems: string[] = [];
    const m = manager(docker, { docker: runner, now: () => NOW, onProblem: (reason: string) => problems.push(reason) });
    const refreshing = m.prepareImage();
    expect(await process(m, instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(sessionCreates(docker)[0]?.at(-1)).toBe(tags.session);
    expect(m.busy()).toBe(true);
    release();
    await refreshing;
    expect(problems).toEqual(["image_refresh_failed"]);
    expect(m.busy()).toBe(false);
  });

  it("組み立て直して名前の外れた前のイメージを、ラベルで選んで ID で片付ける（使うコンテナのあるものは Docker が断る）", async () => {
    const docker = fakeDocker();
    docker.dangling = ["sha256:old-session", "sha256:old-base"];
    await manager(docker).prepareImage();
    expect(docker.calls).toContainEqual(["image", "ls", "--no-trunc", "--quiet", "--filter", "dangling=true", "--filter", "label=dev.nd-factory.session-image"]);
    expect(docker.calls).toContainEqual(["rmi", "sha256:old-session", "sha256:old-base"]);
  });

  it("サイドカーは始めるたびに最新を取り、止まっているサイドカーが前のイメージなら作り直す。動いているものは作り直さない", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const m = manager(docker);
    await process(m, instruction());
    expect(docker.calls).toContainEqual(["pull", SIDECAR_IMAGE]);
    const creates = () => docker.calls.filter((c) => c[0] === "create" && c.includes(NAMES.sidecar));
    expect(creates()).toHaveLength(1);
    // 偽の Docker のコンテナは、どれも sha256:made のイメージで動く
    docker.latest.set(SIDECAR_IMAGE, "sha256:made");
    await process(m, instruction({ generation: 2 }));
    expect(creates()).toHaveLength(1);
    docker.latest.set(SIDECAR_IMAGE, "sha256:newer");
    await process(m, instruction({ generation: 3 }));
    expect(creates()).toHaveLength(1);
    await process(m, instruction({ generation: 4, kind: "stop" }));
    await process(m, instruction({ generation: 5 }));
    expect(creates()).toHaveLength(2);
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
    // 中で取ったイメージのボリュームは残す
    expect(docker.calls.some((c) => c[0] === "volume" && c[1] === "rm")).toBe(false);
  });

  it("サイドカーの最新を取れなくても、手元のイメージで始め、記録に残す", async () => {
    const docker = fakeDocker();
    docker.scripts["clone"] = ok("docker: yes\n");
    const problems: string[] = [];
    const runner: CommandRunner = async (args, opts) => (args[0] === "pull" ? bad(1, "toomanyrequests") : await docker.runner(args, opts));
    expect(await process(manager(docker, { docker: runner, onProblem: (reason: string) => problems.push(reason) }), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(problems).toEqual(["collector_image_not_pulled", "session_sidecar_image_not_pulled"]);
    expect(docker.containers.get(NAMES.sidecar)?.running).toBe(true);
  });

  it.each([
    ["今の nd ランタイムが作った", COLLECTOR_IMAGE, true],
    ["前の nd ランタイムと設置の手順が作った", "node:24-alpine", true],
    ["利用者が別のイメージで作った", "acme/collector:1", false],
  ])("%s収集コンテナが、取った最新と違うイメージなら作り直す: %s", async (_name, from, replaced) => {
    const docker = fakeDocker();
    docker.containers.set("nd-relay-collector", { running: true, labels: {}, args: ["run", "--detach", "--name", "nd-relay-collector", from, "sh", "-c", "exec sleep infinity"] });
    docker.latest.set(COLLECTOR_IMAGE, "sha256:newer");
    expect(await process(manager(docker), instruction())).toEqual([{ ...DONE, kind: "running" }]);
    expect(docker.calls).toContainEqual(["pull", COLLECTOR_IMAGE]);
    expect(docker.calls.some((c) => c[0] === "rm" && c.at(-1) === "nd-relay-collector")).toBe(replaced);
    expect(docker.containers.get("nd-relay-collector")?.args.includes(COLLECTOR_IMAGE)).toBe(replaced || from === COLLECTOR_IMAGE);
  });

  it("サイドカーと収集コンテナは、版とダイジェストを固定しない", () => {
    expect([SIDECAR_IMAGE, COLLECTOR_IMAGE]).toEqual(["docker:dind-rootless", "node:alpine"]);
  });

  it("土台の FROM は、版とダイジェストを固定しない。Debian の版だけを指定する", async () => {
    const text = await readFile(new URL("../session/base.Dockerfile", import.meta.url), "utf8");
    expect([...text.matchAll(/^FROM (\S+)/gm)].map((m) => m[1])).toEqual(["docker:cli", "ghcr.io/astral-sh/uv:latest", "node:bookworm-slim"]);
    expect(text).not.toMatch(/@sha256:/);
  });
});
