import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { publishedImage } from "../scripts/bundle.ts";
import { buildNeeded, buildPublished, type Cli, type FetchText, pruneImages, publishedTag, publishManifest, resolvePublished } from "../scripts/session-image.ts";
import { parsePublishedImage, readSessionFiles, type SessionFiles, sessionImageTags } from "../src/session-image.ts";

// 反映のパイプラインが版ごとのセッションのイメージを置き、束ねる nd ランタイムに名前を書く（#1263。session-images.md の「置き場から取る」）

const REPOSITORY = "public.ecr.aws/example/nd-session";
const DIGEST = `sha256:${"c".repeat(64)}`;

let files: SessionFiles;
let dir: string;
beforeEach(async () => {
  files = await readSessionFiles();
  dir = await mkdtemp(join(tmpdir(), "nd-session-image-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const CLAUDE_SUM = "a".repeat(64);
/** Claude Code の配布元。版 2.1.400 の manifest に、どちらの CPU も CLAUDE_SUM を書く */
const claudeSite: FetchText = async (url) => {
  if (url !== "https://downloads.claude.ai/claude-code-releases/2.1.400/manifest.json") throw new Error(`${url} を取れない（404）`);
  return JSON.stringify({ platforms: { "linux-arm64": { checksum: CLAUDE_SUM }, "linux-x64": { checksum: CLAUDE_SUM } } });
};
/** 置く前の検査がイメージの中で読む値。既定は、検査を通る中身 */
const probe = (more: { claude?: string; entry?: string; kiro?: string[] } = {}): string =>
  [`claude_version 2.1.400`, `claude_sum ${more.claude ?? CLAUDE_SUM}`, `kiro_entry_sum ${more.entry ?? createHash("sha256").update(files["kiro.sh"]).digest("hex")}`, ...(more.kiro ?? []).map((path) => `kiro_file ${path}`), ""].join("\n");

/** 置き場を持つ偽の docker。置き場にある名前は `stored` に持つ。`docker run` は、ネットワークを外した検査なら `contents` を返し、使う検査なら `use` で終わる */
function fakeDocker(stored: Set<string> = new Set(), contents?: string, use = 0) {
  const calls: string[][] = [];
  const docker: Cli = (args) => {
    calls.push([...args]);
    const [first, second] = args;
    if (first === "run") return args.includes("none") ? { code: 0, stdout: contents ?? probe() } : { code: use, stdout: "" };
    if (first === "manifest" && second === "inspect") return { code: stored.has(String(args[2])) ? 0 : 1, stdout: "" };
    if (first === "push") stored.add(String(args[1]));
    if (first === "manifest" && second === "push") return { code: 0, stdout: `${DIGEST}\n` };
    return { code: 0, stdout: "" };
  };
  return { docker, calls, stored };
}

const NOW = Date.parse("2026-12-25T00:00:00Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
/** 置き場にあるイメージ。`age` は置いてからの長さ、`children` を書けば CPU ごとのイメージをまとめたもの */
type Stored = { digest: string; age: number; tags?: string[]; children?: string[] };
const INDEX_TYPE = "application/vnd.docker.distribution.manifest.list.v2+json";

/** 置き場の一覧と削除に答える偽の aws */
function fakeAws(images: Stored[] = [], failures: { failureCode: string }[] = []) {
  const calls: string[][] = [];
  const aws: Cli = (args) => {
    calls.push([...args]);
    if (args[1] === "batch-delete-image") return { code: 0, stdout: JSON.stringify({ failures }) };
    const imageDetails = images.map(({ digest, age, tags, children }) => ({
      imageDigest: digest,
      ...(tags ? { imageTags: tags } : {}),
      imagePushedAt: new Date(NOW - age).toISOString(),
      imageManifestMediaType: children ? INDEX_TYPE : "application/vnd.docker.distribution.manifest.v2+json",
    }));
    return { code: 0, stdout: JSON.stringify({ imageDetails }) };
  };
  return { aws, calls };
}

describe("置き場の名前の形", () => {
  it("置き場・中身の要約値のタグ・ダイジェストに分ける。ダイジェストで固定していない名前は読まない", () => {
    expect(parsePublishedImage(`${REPOSITORY}:0123456789ab@${DIGEST}`)).toEqual({ repository: REPOSITORY, tag: "0123456789ab", digest: DIGEST });
    expect(parsePublishedImage(`${REPOSITORY}:0123456789ab`)).toBeNull();
    expect(parsePublishedImage(`${REPOSITORY}:latest@${DIGEST}`)).toBeNull();
    expect(parsePublishedImage(`${REPOSITORY}@${DIGEST}`)).toBeNull();
  });

  it("層のタグは nd ランタイムの配布物と道具の版によらず、組み立てに使うファイルだけで決まる", () => {
    const { session } = sessionImageTags(files);
    expect(publishedTag(files)).toBe(session.slice(session.indexOf(":") + 1));
    expect(publishedTag({ ...files, "session.sh": `${files["session.sh"]}\n# 次の版` })).not.toBe(publishedTag(files));
  });
});

describe("CPU ごとのイメージを置く", () => {
  it.each(["arm64", "amd64"] as const)("%s: 土台と層を組み立て、層を PC と同じ要約値のタグに CPU を添えて置く", async (arch) => {
    const { docker, calls, stored } = fakeDocker();
    const ref = await buildPublished(files, REPOSITORY, arch, docker, fakeAws().aws, dir, claudeSite, NOW);
    expect(ref).toBe(`${REPOSITORY}:${publishedTag(files)}-${arch}`);
    const built = calls.filter((c) => c[0] === "build");
    expect(built.map((c) => c[c.indexOf("--tag") + 1])).toEqual([sessionImageTags(files).base, ref]);
    expect(built[1]).toEqual(expect.arrayContaining([`BASE=${sessionImageTags(files).base}`]));
    expect([...stored]).toEqual([ref]);
    // 組み立ての文脈に、nd ランタイムの配布物を入れない
    expect((await readdir(dir)).sort()).toEqual(Object.keys(files).sort());
  });

  it("置いてから 1 日以内の同じタグが置き場にあれば、組み立てずに今あるものを使う（#2028）", async () => {
    const tag = `${publishedTag(files)}-arm64`;
    const { docker, calls } = fakeDocker();
    const { aws, calls: asked } = fakeAws([{ digest: DIGEST, age: DAY, tags: [tag] }]);
    expect(await buildPublished(files, REPOSITORY, "arm64", docker, aws, dir, claudeSite, NOW)).toBe(`${REPOSITORY}:${tag}`);
    expect(calls).toEqual([]);
    expect(asked).toEqual([["ecr-public", "describe-images", "--region", "us-east-1", "--output", "json", "--repository-name", "nd-session"]]);
  });

  it("新しいイメージがあっても、タグが違えば（元のファイルが変わったとき・別の CPU）組み立てる", async () => {
    const { docker, calls } = fakeDocker();
    const { aws } = fakeAws([
      { digest: DIGEST, age: HOUR, tags: ["0123456789ab-arm64"] },
      { digest: `sha256:${"d".repeat(64)}`, age: HOUR, tags: [`${publishedTag(files)}-amd64`] },
    ]);
    const ref = await buildPublished(files, REPOSITORY, "arm64", docker, aws, dir, claudeSite, NOW);
    expect(calls).toContainEqual(["push", ref]);
  });

  it("置いた時刻か置き場の一覧を読めなければ、組み立てずに止める", async () => {
    const { docker, calls } = fakeDocker();
    const noTime: Cli = () => ({ code: 0, stdout: JSON.stringify({ imageDetails: [{ imageDigest: DIGEST }] }) });
    await expect(buildPublished(files, REPOSITORY, "arm64", docker, noTime, dir, claudeSite, NOW)).rejects.toThrow("置いた時刻を読めない");
    await expect(buildPublished(files, REPOSITORY, "arm64", docker, () => ({ code: 254, stdout: "" }), dir, claudeSite, NOW)).rejects.toThrow("aws ecr-public describe-images が 254 で終わった");
    expect(calls).toEqual([]);
  });

  it("1 日を過ぎたら、同じタグがあっても、土台から最新を取り直し、前の層を使い回さずに組み立てて置き直す（#1363・#2028）", async () => {
    const tag = `${publishedTag(files)}-arm64`;
    const ref = `${REPOSITORY}:${tag}`;
    const { docker, calls } = fakeDocker(new Set([ref]));
    await buildPublished(files, REPOSITORY, "arm64", docker, fakeAws([{ digest: DIGEST, age: DAY + 1, tags: [tag] }]).aws, dir, claudeSite, NOW);
    const [base, session] = calls.filter((c) => c[0] === "build");
    expect(base).toEqual(expect.arrayContaining(["--pull", "--no-cache"]));
    expect(session).toEqual(expect.arrayContaining(["--no-cache"]));
    expect(calls).toContainEqual(["push", ref]);
  });

  it("組み立てに失敗したら、置かずに止める", async () => {
    const { calls } = fakeDocker();
    const failing: Cli = (args) => {
      calls.push([...args]);
      return { code: args[0] === "build" ? 1 : args[0] === "manifest" ? 1 : 0, stdout: "" };
    };
    await expect(buildPublished(files, REPOSITORY, "amd64", failing, fakeAws().aws, dir, claudeSite, NOW)).rejects.toThrow("docker build");
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });
});

describe("nd-connect（#4298）", () => {
  it.each(["Dockerfile", "project.Dockerfile"] as const)("%s が、PATH に入れる", (name) => {
    expect(files[name]).toMatch(/COPY [^\n]*\bnd-connect\.sh [^\n]*\/opt\/nd-session\/\n/);
    expect(files[name]).toContain("install -m 755 /opt/nd-session/nd-connect.sh /usr/local/bin/nd-connect");
  });
});

describe("gwscli の入口と、その案内の Skill（#3118・#3956）", () => {
  it("層の組み立てで、公式の npm のパッケージを版を指定せずに入れ、PATH の gwscli を入口に替える。失敗したら組み立てが止まる", () => {
    expect(files.Dockerfile).toMatch(/&& npm install -g @googleworkspace\/gwscli \\\n {2}&& ln -s "\$\(readlink -e \/usr\/local\/bin\/gwscli\)" \/usr\/local\/lib\/gwscli && rm \/usr\/local\/bin\/gwscli && install -m 755 \/opt\/nd-session\/gwscli\.sh \/usr\/local\/bin\/gwscli &&/);
    expect(files["project.Dockerfile"]).toContain("install -m 755 /opt/nd-session/gwscli.sh /usr/local/bin/gwscli");
    expect(files.Dockerfile).toContain('SHELL ["/bin/bash", "-euo", "pipefail", "-c"]');
  });

  describe("案内", () => {
    const guide = () => {
      const [, front = "", body = ""] = files["google-files.md"].split(/^---$/m);
      return { front, body };
    };

    it("管理の置き場の Skill に、コネクタの道具を先に使い、コマンドが要るときだけ gwscli を使うと書く", () => {
      expect(files.Dockerfile).toContain("COPY google-files.md /etc/claude-code/.claude/skills/google-files/SKILL.md");
      const { front, body } = guide();
      expect(front).toMatch(/^name: google-files$/m);
      expect(front).toMatch(/^description: .*ドライブ.*ドキュメント.*スプレッドシート.*gwscli/m);
      expect(body).toMatch(/コネクタの道具.*を先に使い、コマンドが要るときだけ `gwscli` を使う/);
      expect(body).not.toContain("この案内を外す");
    });

    it("頼まれた読み取りをそのまま打ち、つなぐ URL と渡る権限を会話へ出し、背景で打ち直して、通ったら続ける", () => {
      const { body } = guide();
      expect(body).toMatch(/頼まれた読み取りを、そのまま打つ[^]*\/connect\/google-workspace\?team=[^]*渡る権限」と一緒に会話へ出す[^]*背景で 5 秒ごとに打ち直す[^]*通ったら[^]*続きを進める/);
      expect(body).toMatch(/### 渡る権限\n\n- ドライブ.*読む\n- .*作ったか開いたファイルにだけ書く/);
    });

    it("戻り先の URL を写して貼る手順も、その手順を持つ Skill へ進ませる文も無い", () => {
      expect(guide().body).not.toMatch(/url-login|貼|127\.0\.0\.1|localhost/);
    });
  });

  it.each(["google-files.md", "gwscli.sh", "nd-connect.sh"] as const)("%s を変えると、層のタグが変わる", (name) => {
    expect(publishedTag({ ...files, [name]: "" })).not.toBe(publishedTag(files));
  });
});

describe("置く前の検査（#1442）", () => {
  it.each(["arm64", "amd64"] as const)("%s: 組み立てた層を、ネットワークを外して中身を調べ、利用者として使えることを確かめてから置く", async (arch) => {
    const { docker, calls } = fakeDocker();
    const ref = await buildPublished(files, REPOSITORY, arch, docker, fakeAws().aws, dir, claudeSite, NOW);
    const runs = calls.filter((c) => c[0] === "run");
    expect(runs[0]).toEqual(expect.arrayContaining(["--network", "none", "--user", "0", ref]));
    // Claude Code・Codex・NDF がすぐ起動し、Kiro と gwscli の本体は初めて使うときに配布元から入る
    expect(runs[1]?.at(-1)).toMatch(/claude --version.*codex --version.*ndf --version.*kiro-cli --version.*gwscli version/);
    expect(runs[1]).not.toContain("none");
    expect(calls.findIndex((c) => c[0] === "push")).toBeGreaterThan(calls.lastIndexOf(runs[1]!));
  });

  it.each([
    ["Kiro の本体が入っている", { kiro: ["/usr/local/bin/kiro-cli-chat"] }, "Kiro の本体が入っている"],
    ["kiro-cli が入口でない", { entry: "b".repeat(64) }, "Kiro の入口"],
    ["Claude Code の本体が配布元の SHA-256 と違う", { claude: "b".repeat(64) }, "配布元の SHA-256 と一致しない"],
  ])("%sなら、置かずに止める", async (_name, contents, message) => {
    const { docker, calls } = fakeDocker(new Set(), probe(contents));
    await expect(buildPublished(files, REPOSITORY, "arm64", docker, fakeAws().aws, dir, claudeSite, NOW)).rejects.toThrow(message);
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });

  it("配布元の manifest を読めなければ、置かずに止める", async () => {
    const { docker, calls } = fakeDocker(new Set(), probe().replace("2.1.400", "2.1.401"));
    await expect(buildPublished(files, REPOSITORY, "amd64", docker, fakeAws().aws, dir, claudeSite, NOW)).rejects.toThrow("404");
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });

  it("利用者として使えなければ（Kiro を入れられないときも）、置かずに止める", async () => {
    const { docker, calls } = fakeDocker(new Set(), undefined, 1);
    await expect(buildPublished(files, REPOSITORY, "arm64", docker, fakeAws().aws, dir, claudeSite, NOW)).rejects.toThrow("docker run");
    expect(calls.some((c) => c[0] === "push")).toBe(false);
  });
});

describe("2 つの CPU のイメージをまとめる", () => {
  it("arm64 と amd64 を 1 つのタグにまとめて置き、ダイジェストで固定した名前を返す", () => {
    const { docker, calls } = fakeDocker();
    const tag = `${REPOSITORY}:${publishedTag(files)}`;
    expect(publishManifest(files, REPOSITORY, docker, fakeAws().aws)).toBe(`${tag}@${DIGEST}`);
    expect(calls[0]).toEqual(["manifest", "create", "--amend", tag, `${tag}-arm64`, `${tag}-amd64`]);
  });

  const archs = (tag: string, arm64: number, amd64: number): Stored[] => [
    { digest: `sha256:${"a".repeat(64)}`, age: arm64, tags: [`${tag}-arm64`] },
    { digest: `sha256:${"b".repeat(64)}`, age: amd64, tags: [`${tag}-amd64`] },
  ];

  it("まとめた後に CPU ごとのイメージが替わっていなければ、置かずに、今ある名前をダイジェストつきで返す（#2028）", () => {
    const { docker, calls } = fakeDocker();
    const tag = publishedTag(files);
    const existing = `sha256:${"e".repeat(64)}`;
    const { aws } = fakeAws([{ digest: existing, age: HOUR, tags: [tag], children: [] }, ...archs(tag, 2 * HOUR, 2 * HOUR)]);
    expect(publishManifest(files, REPOSITORY, docker, aws)).toBe(`${REPOSITORY}:${tag}@${existing}`);
    expect(calls).toEqual([]);
  });

  it("片方の CPU だけでも置き直していれば、まとめ直す", () => {
    const { docker, calls } = fakeDocker();
    const tag = publishedTag(files);
    const { aws } = fakeAws([{ digest: `sha256:${"e".repeat(64)}`, age: 20 * HOUR, tags: [tag], children: [] }, ...archs(tag, 21 * HOUR, HOUR)]);
    expect(publishManifest(files, REPOSITORY, docker, aws)).toBe(`${REPOSITORY}:${tag}@${DIGEST}`);
    expect(calls).toContainEqual(["manifest", "push", "--purge", `${REPOSITORY}:${tag}`]);
  });

  it("ダイジェストを読めなければ止める", () => {
    const docker: Cli = () => ({ code: 0, stdout: "" });
    expect(() => publishManifest(files, REPOSITORY, docker, fakeAws().aws)).toThrow("ダイジェスト");
  });
});

describe("組み立てが要るかと、今あるイメージの名前（#3523）", () => {
  const stored = (age: number, amd64Age = age): Stored[] => {
    const tag = publishedTag(files);
    return [
      { digest: DIGEST, age: age - 1, tags: [tag], children: ["sha256:a", "sha256:b"] },
      { digest: "sha256:a", age, tags: [`${tag}-arm64`] },
      { digest: "sha256:b", age: amd64Age, tags: [`${tag}-amd64`] },
    ];
  };
  const needed = (images: Stored[]) => buildNeeded(files, REPOSITORY, fakeAws(images).aws, NOW);

  it("同じファイルで組み立てたイメージが、どの CPU も置いてから 1 日以内なら、組み立ては要らない", () => {
    expect(needed(stored(DAY))).toBe(false);
  });

  it("1 日を過ぎた CPU があるか、ファイルが変わっていれば、組み立てが要る", () => {
    expect(needed(stored(DAY + 1))).toBe(true);
    expect(needed(stored(HOUR, DAY + 1))).toBe(true);
    const before = stored(HOUR);
    files = { ...files, "kiro.sh": `${files["kiro.sh"]}\n# 変えた` };
    expect(needed(before)).toBe(true);
  });

  it("CPU ごとのイメージを置いた後にまとめていなければ、組み立ての段が要り、名前も出さない", () => {
    const images = stored(HOUR).map((image) => (image.children ? { ...image, age: DAY } : image));
    expect(needed(images)).toBe(true);
    expect(() => resolvePublished(files, REPOSITORY, fakeAws(images).aws)).toThrow();
  });

  it("組み立てを飛ばしたときも、置き場にある前のイメージの名前をダイジェストつきで返す。無ければ止める", () => {
    expect(resolvePublished(files, REPOSITORY, fakeAws(stored(HOUR)).aws)).toBe(`${REPOSITORY}:${publishedTag(files)}@${DIGEST}`);
    expect(() => resolvePublished(files, REPOSITORY, fakeAws([]).aws)).toThrow();
  });
});

describe("置き場の古いイメージを消す（#2028）", () => {
  const name = (digest: string) => `${REPOSITORY}:0123456789ab@${digest}`;
  /** まとめ `id` と、その少し前に置いた 2 つの CPU のイメージ */
  const set = (id: string, age: number): Stored[] => [
    { digest: id, age, children: [`${id}-arm64`, `${id}-amd64`] },
    { digest: `${id}-arm64`, age: age + HOUR },
    { digest: `${id}-amd64`, age: age + HOUR },
  ];
  const prune = (images: Stored[], distributed: string, failures?: { failureCode: string }[]) => {
    const { aws, calls } = fakeAws(images, failures);
    const docker: Cli = (args) => {
      const found = images.find((image) => args[2] === `${REPOSITORY}@${image.digest}`);
      return { code: 0, stdout: JSON.stringify({ manifests: (found?.children ?? []).map((digest) => ({ digest })) }) };
    };
    const run = () => pruneImages(REPOSITORY, name(distributed), docker, aws, NOW);
    return { run, deletes: () => calls.filter((c) => c[1] === "batch-delete-image") };
  };

  it("次のイメージに替わってから 14 日を過ぎたものを、まとめをすべて消し終えてから、指していた CPU ごとのイメージを別の要求で消す（#2564）", () => {
    const { run, deletes } = prune([...set("new", HOUR), ...set("kept", 14 * DAY), ...set("replaced", 15 * DAY), ...set("old", 16 * DAY)], "new");
    // kept は 1 時間前に、replaced はちょうど 14 日前に替わった
    expect(run()).toEqual(["old", "old-arm64", "old-amd64"]);
    const request = ["ecr-public", "batch-delete-image", "--region", "us-east-1", "--output", "json", "--repository-name", "nd-session", "--image-ids"];
    expect(deletes()).toEqual([
      [...request, "imageDigest=old"],
      [...request, "imageDigest=old-arm64", "imageDigest=old-amd64"],
    ]);
  });

  it("まとめの削除が 1 回の上限を超えて分かれても、CPU ごとのイメージはその後の要求で消す（#2564）", () => {
    const olds = Array.from({ length: 101 }, (_, i) => set(`old-${i}`, 30 * DAY + i * DAY)).flat();
    const { run, deletes } = prune([...set("new", 20 * DAY), ...olds], "new");
    run();
    const kinds = deletes().map((c) => c.filter((arg) => arg.startsWith("imageDigest=")).map((arg) => (/-(arm64|amd64)$/.test(arg) ? "single" : "index")));
    expect(kinds.map((ids) => [...new Set(ids)])).toEqual([["index"], ["index"], ["single"], ["single"], ["single"]]);
    expect(kinds.map((ids) => ids.length)).toEqual([100, 1, 100, 100, 2]);
  });

  it("まとめを消せなければ、CPU ごとのイメージの削除を始めずに止める（#2564）", () => {
    const { run, deletes } = prune([...set("new", 20 * DAY), ...set("old", 30 * DAY)], "new", [{ failureCode: "ImageNotFound" }]);
    expect(run).toThrow("1 件消せない: ImageNotFound");
    expect(deletes()).toHaveLength(1);
  });

  it("配った nd ランタイムが指すイメージは、どれだけ古くても、指している CPU ごとのイメージと一緒に残す", () => {
    const { run } = prune([...set("undeployed", HOUR), ...set("between", 20 * DAY), ...set("live", 60 * DAY), ...set("old", 90 * DAY)], "live");
    expect(run()).toEqual(["old", "old-arm64", "old-amd64"]);
  });

  it("長く替わらなかったイメージは、替わった直後には消さない", () => {
    const { run, deletes } = prune([...set("new", HOUR), ...set("before", 60 * DAY)], "new");
    expect(run()).toEqual([]);
    expect(deletes()).toEqual([]);
  });

  it("まとめられずに残った CPU ごとのイメージも、14 日を過ぎたら消す", () => {
    const { run } = prune([...set("new", HOUR), { digest: "orphan", age: 14 * DAY + 1 }, { digest: "fresh", age: DAY }], "new");
    expect(run()).toEqual(["orphan"]);
  });

  it("100 件ずつに分けて消す", () => {
    const orphans = Array.from({ length: 101 }, (_, i) => ({ digest: `orphan-${i}`, age: 30 * DAY }));
    const { run, deletes } = prune([...set("new", HOUR), ...orphans], "new");
    expect(run()).toHaveLength(101);
    expect(deletes().map((c) => c.filter((arg) => arg.startsWith("imageDigest=")).length)).toEqual([100, 1]);
  });

  it("配った nd ランタイムが指すイメージが置き場に見つからなければ、何も消さずに止める", () => {
    const { run, deletes } = prune([...set("new", HOUR), ...set("old", 90 * DAY)], "missing");
    expect(run).toThrow("何も消さない");
    expect(deletes()).toEqual([]);
  });

  it("消せないものがあれば、理由を示して失敗で終わる", () => {
    const { run } = prune([...set("new", HOUR), { digest: "orphan", age: 30 * DAY }], "new", [{ failureCode: "ImageReferencedByManifestList" }]);
    expect(run).toThrow("1 件消せない: ImageReferencedByManifestList");
  });
});

describe("パイプラインでの起動", () => {
  it("npm ci をしていない場所でも、手順のスクリプトを読み込んで動かせる", async () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    for (const path of ["scripts/session-image.ts", "src/session-image.ts"]) await cp(join(root, path), join(dir, path));
    await writeFile(join(dir, "package.json"), '{ "type": "module" }');
    const run = spawnSync(process.execPath, [join(dir, "scripts/session-image.ts"), "publish", ""], { encoding: "utf8" });
    expect(run.stderr).toContain("置き場の指定が無い");
    expect(run.status).toBe(1);
  });
});

describe("束ねる nd ランタイムに書く名前", () => {
  it("置いたイメージの名前をそのまま書く。無ければ空（PC が組み立てる）", () => {
    const published = `${REPOSITORY}:${publishedTag(files)}@${DIGEST}`;
    expect(publishedImage(published, files)).toBe(published);
    expect(publishedImage(undefined, files)).toBe("");
    expect(publishedImage("", files)).toBe("");
  });

  it.each([
    ["形が違う", `${REPOSITORY}:latest`],
    ["タグが束ねるファイルの要約値と違う", `${REPOSITORY}:0123456789ab@${DIGEST}`],
  ])("%sなら束ねずに止める", (_name, value) => {
    expect(() => publishedImage(value, files)).toThrow("ND_SESSION_IMAGE");
  });
});
