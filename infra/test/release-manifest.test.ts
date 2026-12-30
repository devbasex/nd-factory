import { generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import type { ReleaseDraft } from "@nd-factory/contracts/release-manifest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { contentDigest } from "../lib/release-draft.ts";
import { releaseManifest, type ReleaseManifestParts } from "../lib/release-manifest.ts";
import { newAppStack } from "./app-stack/support.ts";
import { GUARD, limitedUntil } from "./guard-support.ts";
import { BUCKET, DIGEST, loadCore, synth, world } from "./release-support.ts";
import { BASE_SETTINGS, PIPELINE_SETTINGS, tempNdRuntimeBundle } from "./support.ts";

// Release Manifest と通し番号（docs/nd-factory/release-channels.md）。aws と GitHub は偽で、署名の部品は core の本物を通す

let core: ReleaseManifestParts;
let draft: ReleaseDraft;
beforeAll(async () => {
  core = await loadCore();
  draft = synth(PIPELINE_SETTINGS).Metadata.ReleaseDraft;
});

let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world(core, draft);
});

describe("通し番号", () => {
  it("2 つの反映が重なっても、同じ番号が 2 つできず、先に取った印を書き換えない", async () => {
    expect((await Promise.all([1, 2, 3].map((n) => w.claim(n)))).sort()).toEqual([1, 2, 3]);
    const commits = [1, 2, 3].map((n) => (JSON.parse(w.objects.get(`releases/claims/${n}.json`)!) as { commit: string }).commit);
    expect(new Set(commits).size).toBe(3);
  });

  it("桁が増えても、最大の番号の次を取る", async () => {
    for (const n of [2, 9, 10]) w.objects.set(`releases/claims/${n}.json`, "{}");
    expect(await w.claim()).toBe(11);
  });

  it("反映に失敗した番号は欠番になり、指し先は前のまま変わらない", async () => {
    await w.deploy();
    expect(await w.deploy({ deployFails: true })).toBe(2);
    expect(w.state.channel).toBe("1");
    expect(await w.deploy()).toBe(3);
    expect(w.state.channel).toBe("3");
  });
});

describe("Release Manifest", () => {
  it("配布キーの署名が合い、契約の形で、通し番号とコミットと部品を持つ", async () => {
    const sequence = await w.deploy();
    expect(await w.manifest(sequence)).toEqual({
      format: 1, number: "2026.12.28-0524", channel: "dev", sequence: 1, created_at: "2026-12-28T05:24:00.000Z",
      components: { service: { commit: "1".repeat(40) }, ...draft.components },
      accepts: { front: [], runtime: [] }, data: DATA_FORMS, floors: { stable: 0, runtime: 1 },
    });
  });

  it.each([
    ["署名できない", "sign"],
    ["置き場に書けない", "put-object"],
  ])("%s ときは、今の指し先のまま反映を続ける", async (_, failing) => {
    await w.deploy();
    const sequence = await w.claim();
    w.state.failing = failing;
    expect(await w.make(sequence)).toBe("1");
    expect(w.objects.has(`releases/${sequence}.jws`)).toBe(false);
    expect(w.logs.at(-1)).toContain("警告");
  });

  it("認証なしの読み取りの上限で断られたら、上限が戻るまで待って署名する", async () => {
    const reset = Date.parse("2026-12-28T05:30:00Z");
    w.state.refused = limitedUntil(reset);
    const sequence = await w.deploy();
    expect(w.state.channel).toBe(String(sequence));
    expect(w.state.now).toBeGreaterThanOrEqual(reset);
    expect((await w.manifest(sequence)).sequence).toBe(sequence);
  });

  it("上限が戻らず保護を確かめられなければ、署名せず、指し先を変えずに理由を残す", async () => {
    w.state.channel = "1";
    w.state.refused = limitedUntil(Infinity);
    await w.claim();
    expect(await w.make(2)).toBe("1");
    expect([...w.objects.keys()].filter((name) => name.endsWith(".jws"))).toEqual([]);
    expect(w.logs.join("\n")).toContain("警告: Release Manifest を作らない（起点のブランチの保護を読めない（GitHub が 403 を返した。認証なしの読み取りの上限に当たった");
  });

  it("番号を取れなかった反映と、今の指し先より古い番号の反映は、指し先を変えない", async () => {
    w.state.channel = "5";
    for (const claimed of ["0", "", "4", "5"]) expect(await w.make(claimed)).toBe("5");
  });

  it("今の指し先を読めなければ、指し先を消さないよう反映を止める", async () => {
    w.state.failing = "describe-stacks";
    await expect(w.make(1)).rejects.toThrow(/describe-stacks/);
  });

  it("指し先を受けない版へ戻す反映には、何も渡さない", async () => {
    expect(await releaseManifest(GUARD, {}, "1", core, { aws: async () => { throw new Error("呼ばない"); }, fetch, sleep: async () => {}, log: () => {} })).toEqual({ sequence: "", runtime: "" });
  });

  it("反映のステージだけをやり直すと、前の回が置いたものを使い、中身が違えば使わない", async () => {
    const sequence = await w.claim();
    await w.make(sequence);
    const placed = w.objects.get("releases/1.jws");
    expect(await w.make(sequence)).toBe("1");
    expect(await w.make(sequence, { ...draft, floors: { runtime: 2 } })).toBe("");
    expect(w.objects.get("releases/1.jws")).toBe(placed);
  });
});

describe("中身の同じ部品", () => {
  const bundle = (version: string, body = "0") => `// nd-runtime ${version}\nexport const version = "${version}";\nexport const main = () => ${body};\n`;
  const drafts = (...bundles: string[]) => bundles.map((text) => synth(PIPELINE_SETTINGS, text).Metadata.ReleaseDraft);

  it("版の文字列だけが違えば、前の版と SHA-256 を引き継ぐ。中身が違えば新しくする", async () => {
    const [first, renamed, changed] = drafts(bundle("2026.1228.524"), bundle("2026.1228.600"), bundle("2026.1228.700", "1"));
    expect(renamed!.components.runtime.sha256).not.toBe(first!.components.runtime.sha256);
    await w.deploy({ given: first! });
    await w.deploy({ given: renamed! });
    expect((await w.manifest(2)).components.runtime).toEqual(first!.components.runtime);
    await w.deploy({ given: changed! });
    expect((await w.manifest(3)).components.runtime).toEqual(changed!.components.runtime);
  });

  it("前の Release Manifest の署名が配布キーと合わなければ、引き継がない", async () => {
    const [first, renamed] = drafts(bundle("2026.1228.524"), bundle("2026.1228.600"));
    await w.deploy({ given: first! });
    w.state.signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
    await w.deploy({ given: renamed! });
    expect((await w.manifest(2)).components.runtime).toEqual(renamed!.components.runtime);
  });

  it("要約値は、版の文字列が違っても同じで、中身が違えば変わる", () => {
    expect(contentDigest(bundle("1.0.0"), "1.0.0")).toBe(contentDigest(bundle("1.0.10"), "1.0.10"));
    expect(contentDigest(bundle("1.0.0", "1"), "1.0.0")).not.toBe(contentDigest(bundle("1.0.0"), "1.0.0"));
  });
});

describe("指し先の nd ランタイムの版", () => {
  const runtimeOf = async (sequence: number) => (await w.manifest(sequence)).components.runtime.version;

  it("通し番号と一緒に、Release Manifest に書いた版を渡す。作れなければ、今の指し先の版のままにする", async () => {
    const sequence = await w.deploy();
    expect(w.state).toMatchObject({ channel: "1", channelRuntime: await runtimeOf(sequence) });
    w.state.channelRuntime = "12.21.0-dev.1";
    w.state.failing = "sign";
    expect(await w.point(await w.claim())).toEqual({ sequence: "1", runtime: "12.21.0-dev.1" });
  });

  it("中身が同じで前の版を引き継いだら、組み立てた版でなく、引き継いだ版を渡す", async () => {
    await w.deploy();
    const renamed = { ...draft, components: { ...draft.components, runtime: { ...draft.components.runtime, version: "2099.101.1" } } };
    expect(await w.point(await w.claim(), renamed)).toEqual({ sequence: "2", runtime: draft.components.runtime.version });
  });

  it("通し番号だけを受けるテンプレートには、版を渡さない", async () => {
    expect(await w.point(await w.claim(), draft, { Parameters: { ReleaseChannelDev: {} }, Metadata: { ReleaseDraft: draft } })).toEqual({ sequence: "1", runtime: "" });
  });
});

describe("アプリのスタック", () => {
  it("インフラの値を載せない。イメージはダイジェストだけを載せる", async () => {
    const sequence = await w.deploy();
    const manifest = await w.manifest(sequence);
    expect(manifest.components.session_image).toEqual({ digest: DIGEST });
    const text = JSON.stringify(manifest);
    for (const value of ["public.ecr.aws", "nd-session", BUCKET, "123456789012", "us-west-2", "arn:", "acme", "example"]) expect(text).not.toContain(value);
  });

  it("NDF の版とコミットは、固定の値のファイルから取る", () => {
    const pin = readFileSync(new URL("../../ndf-pin.json", import.meta.url), "utf8");
    const { version, tag, commit } = draft.components.ndf;
    expect(tag).toBe(`ndf--v${version}`);
    expect(pin).toContain(`"${tag}"`);
    expect(pin).toContain(`"${commit}"`);
  });

  it("データの形の番号は、NDF の配布物の番号と照らしてから載せる", async () => {
    const form = JSON.parse(readFileSync(new URL("../../packages/contracts/data/data-form.json", import.meta.url), "utf8")) as ReleaseDraft["data"];
    expect((await w.manifest(await w.deploy())).data).toEqual({ writes: form.writes, reads: form.reads });

    const bundle = tempNdRuntimeBundle();
    writeFileSync(join(dirname(bundle), "ndf-record-format.json"), JSON.stringify({ writes: 99, reads: { from: 1, to: 99 } }));
    expect(() => newAppStack(PIPELINE_SETTINGS, undefined, bundle)).toThrow(/data-form\.json の ndf を合わせ/);
  });

  it("今の stable が読める番号の口は、行を書く関数へ、既定の空（制限なし）で渡る", () => {
    const { Parameters, Resources } = synth(PIPELINE_SETTINGS);
    expect(Parameters.StableDataReadsTo).toMatchObject({ Default: "" });
    const functions = Object.values(Resources as Record<string, { Type: string; Properties: { FunctionName?: string; Environment?: { Variables: Record<string, unknown> } } }>).filter(({ Type }) => Type === "AWS::Lambda::Function");
    for (const name of ["api-fn", "machine-api", "machine-socket", "row-migrate", "notify-fn", "local-purge"]) {
      const fn = functions.find(({ Properties }) => Properties.FunctionName?.endsWith(`-${name}`));
      expect(fn?.Properties.Environment?.Variables.STABLE_DATA_READS_TO, name).toEqual({ Ref: "StableDataReadsTo" });
    }
  });

  it("反映のパイプラインが無い設置は、指し先も中身も持たない", () => {
    const { Metadata, Parameters } = synth(BASE_SETTINGS);
    expect(Metadata).not.toHaveProperty("ReleaseDraft");
    expect(Parameters).not.toHaveProperty("ReleaseChannelDev");
    expect(Parameters).not.toHaveProperty("StableDataReadsTo");
  });

  it("指し先を、更新の受け渡しを受ける関数と、フロントの操作を受ける関数へ渡す。既定は空で、版だけが無くても反映できる", () => {
    const { Parameters, Resources } = synth(PIPELINE_SETTINGS);
    for (const name of ["ReleaseChannelDev", "ReleaseChannelDevRuntime"]) expect(Parameters[name]).toMatchObject({ Default: "" });
    const functions = Object.values(Resources as Record<string, { Properties?: { FunctionName?: string; Environment?: { Variables: Record<string, unknown> } } }>);
    for (const name of ["acme-test-api-fn", "acme-test-machine-api"]) {
      const fn = functions.find(({ Properties }) => Properties?.FunctionName === name);
      expect(fn?.Properties?.Environment?.Variables["RELEASE_CHANNEL_DEV"], name).toEqual({ "Fn::Join": [",", [{ Ref: "ReleaseChannelDev" }, { Ref: "ReleaseChannelDevRuntime" }]] });
    }
  });
});
