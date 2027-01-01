import { execFileSync, spawnSync } from "node:child_process";
import { generateKeyPairSync, type JsonWebKey } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ReleaseDraft } from "@nd-factory/contracts/release-manifest";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { claimRelease, devNumberOf, nextDevNumber } from "../lib/release-claim.ts";
import { type ManifestParts, runtimeRelease } from "../lib/runtime-release.ts";
import { GUARD } from "./guard-support.ts";
import { loadCore, synth, world } from "./release-support.ts";
import { PIPELINE_SETTINGS } from "./support.ts";

// dev の番号（X.Y.Z-dev.N）と、踏み台の版を配り続けること（docs/nd-factory/release-channels.md の「採番」と
// 「登録済みの PC を切り替える手順」。#3497）。aws と GitHub は偽で、署名の部品は core の本物を通す

const NDF = "13.0.1";
const CLAIM = { commit: "1".repeat(40), created_at: "2027-01-05T00:03:00.000Z" };
type Core = Awaited<ReturnType<typeof loadCore>> & ManifestParts;
let core: Core;
let draft: ReleaseDraft;
beforeAll(async () => {
  core = { ...(await loadCore()), ...((await import(new URL("../../packages/core/src/auth/runtime-manifest.ts", import.meta.url).href)) as object) } as Core;
  draft = synth(PIPELINE_SETTINGS).Metadata.ReleaseDraft;
});
let w: ReturnType<typeof world>;
beforeEach(() => {
  w = world(core, draft);
});

describe("次の dev の番号", () => {
  const claimDev = async () => (await claimRelease(w.store, devNumberOf(w.store, NDF), CLAIM)).number;

  it("初めの番号は NDF の番号に揃え、反映のたびに 1 つ進む。間に年月日の番号の反映が入っても続きから進む", async () => {
    await w.claim();
    await w.claim();
    expect([await claimDev(), await claimDev()]).toEqual(["13.0.1-dev.1", "13.0.1-dev.2"]);
    await w.claim();
    expect(await claimDev()).toBe("13.0.1-dev.3");
  });

  it("並んだ反映は番号を取り合わず、通し番号の順に 1 つずつ進む", async () => {
    await Promise.all(Array.from({ length: 5 }, claimDev));
    const numbers = [1, 2, 3, 4, 5].map((n) => (JSON.parse(w.objects.get(`releases/claims/${n}.json`)!) as { number: string }).number);
    expect(numbers).toEqual([1, 2, 3, 4, 5].map((n) => `13.0.1-dev.${n}`));
  });

  it("急ぎの直しが予定していた stable の番号を先に使ったら、次の番号へ進む", async () => {
    await claimDev();
    await w.claim(1, "13.0.1");
    expect([await claimDev(), await claimDev()]).toEqual(["13.0.2-dev.1", "13.0.2-dev.2"]);
  });

  it.each([
    ["予定が stable より先なら変えない", ["12.21.1", "12.22.0-dev.9"], "12.22.0-dev.10"],
    ["stable が続けて出たら、大きい方の次にする", ["12.21.2", "12.21.1", "12.21.1-dev.7"], "12.21.3-dev.1"],
  ])("%s", (_, taken, next) => {
    expect(nextDevNumber(taken, NDF)).toBe(next);
  });
});

describe("準備の段が打つ命令", () => {
  // aws の代わり。S3 の置き場をフォルダーで持つ
  const AWS = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const args = process.argv.slice(2), value = (name) => args[args.indexOf(name) + 1], at = (key) => path.join(process.env.FAKE_S3, path.basename(key));
const reply = (body) => console.log(JSON.stringify(body));
if (args[1] === "assume-role") reply({ Credentials: { AccessKeyId: "x", SecretAccessKey: "x", SessionToken: "x" } });
else if (args[1] === process.env.FAKE_FAILS) { console.error("An error occurred (AccessDenied) when calling the operation"); process.exitCode = 254; }
else if (args[1] === "describe-stacks") reply({ Stacks: [{ Outputs: [{ OutputKey: "WebBucketName", OutputValue: "amzn-s3-demo-bucket" }] }] });
else if (args[1] === "list-objects-v2") reply(fs.readdirSync(process.env.FAKE_S3).map((name) => "releases/claims/" + name));
else if (args[1] === "get-object") { fs.copyFileSync(at(value("--key")), args[args.indexOf("--key") + 2]); reply({}); }
else { fs.copyFileSync(value("--body"), at(value("--key"))); reply({}); }
`;
  const REPO = fileURLToPath(new URL("../../", import.meta.url));
  let s3: string;
  let bin: string;
  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "nd-claim-"));
    [s3, bin] = [join(dir, "s3"), join(dir, "bin")];
    for (const path of [s3, bin]) mkdirSync(path);
    writeFileSync(join(bin, "aws"), AWS, { mode: 0o755 });
  });
  const run = (args: string[], fails = "") => {
    const target = { region: "us-west-2", account: "123456789012", appStack: "acme-test-app", lookupRole: "lookup" };
    const env = { ...process.env, PATH: `${bin}:${process.env["PATH"]}`, FAKE_S3: s3, FAKE_FAILS: fails, ND_RELEASE_CLAIM: JSON.stringify(target), CODEBUILD_RESOLVED_SOURCE_VERSION: CLAIM.commit };
    const { status, stdout } = spawnSync(process.execPath, [join(REPO, "infra/lib/release-claim.ts"), ...args], { encoding: "utf8", env });
    return { status, stdout };
  };
  const numberAt = (sequence: number) => (JSON.parse(readFileSync(join(s3, `${sequence}.json`), "utf8")) as { number: string }).number;

  it("今の手順では、通し番号と、固定の点の NDF の番号から始まる dev の番号を出す", () => {
    const { ndf_tag } = JSON.parse(readFileSync(join(REPO, "ndf-pin.json"), "utf8")) as { ndf_tag: string };
    const first = `${ndf_tag.replace("ndf--v", "")}-dev.1`;
    expect(run(["--dev-number"])).toEqual({ status: 0, stdout: `1,${first}` });
    expect(numberAt(1)).toBe(first);
  });

  it("パイプラインのスタックを反映する前の手順では、失敗せず、通し番号だけを出して年月日の番号で取る", () => {
    expect(run([])).toEqual({ status: 0, stdout: "1" });
    expect(numberAt(1)).toMatch(/^\d{4}\.\d{2}\.\d{2}-\d{4}$/);
    expect(`${numberAt(1)}+`).toBe(execFileSync(process.execPath, [join(REPO, "packages/contracts/scripts/git-version.ts")], { encoding: "utf8" }).replace(/[0-9a-f]+\n$/, ""));
  });

  it("番号を取れなければ、何も出さずに失敗で終わり、準備の手順が年月日の番号で続ける", () => {
    expect(run(["--dev-number"], "put-object")).toEqual({ status: 1, stdout: "" });
  });
});

describe("反映をくり返したときの、2 つの配り方", () => {
  const built = (version: string, body: string) => synth(PIPELINE_SETTINGS, `// nd-runtime ${version}\nexport const version = "${version}";\nexport const main = () => ${body};\n`);
  /** 反映 1 回。number が null なら、番号を取れずに年月日の番号のまま続ける */
  async function deploy(number: string | null, body: string, { version = number ?? "", rules = true } = {}) {
    const template = built(version, body);
    const sequence = number === null ? 0 : await w.claim(1, number);
    const release = await runtimeRelease(GUARD, template, core, { aws: w.aws, fetch: async () => Response.json(rules ? ["deletion", "non_fast_forward", "pull_request", "required_status_checks"].map((type) => ({ type, parameters: { required_status_checks: [{ context: "check" }] } })) : []), sleep: async () => {}, log: () => {} });
    const pointer = await w.point(sequence, template.Metadata.ReleaseDraft);
    Object.assign(w.state, { release, channel: pointer.sequence, channelRuntime: pointer.runtime });
    return template.Metadata.ReleaseDraft.components;
  }
  const stone = async (key = w.state.signing) => core.verifyRuntimeManifest(w.state.release.split(",")[1]!, await core.fingerprintOf(key.publicKey.export({ format: "jwk" }) as JsonWebKey));
  const DATED = "2026.1231.2359";

  it("番号を取れた反映では、中身が変わった配布物だけが dev の番号になり、拡張機能の番号は変わらない", async () => {
    const before = await deploy(null, "0", { version: DATED });
    await deploy("13.0.1-dev.1", "1");
    expect(w.state.channelRuntime).toBe("13.0.1-dev.1");
    await deploy("13.0.1-dev.2", "1");
    expect(w.state.channelRuntime).toBe("13.0.1-dev.1");
    const after = await deploy("13.0.1-dev.3", "2");
    expect(w.state.channelRuntime).toBe("13.0.1-dev.3");
    expect((await w.manifest(3)).number).toBe("13.0.1-dev.3");
    expect(after.browser_extension).toEqual(before.browser_extension);
  });

  it("dev の番号の反映の後も、最後の年月日の版を踏み台として配り続ける", async () => {
    const { runtime } = await deploy(null, "0", { version: DATED });
    await deploy("13.0.1-dev.1", "1");
    await deploy("13.0.1-dev.2", "2", { rules: false });
    expect(await stone()).toMatchObject({ version: DATED, sha256: runtime.sha256 });
  });

  it("配布キーが替わると、踏み台のマニフェストを今の配布キーで署名し直す", async () => {
    const { runtime } = await deploy(null, "0", { version: DATED });
    const old = w.state.signing;
    Object.assign(w.state, { previous: old, signing: generateKeyPairSync("ec", { namedCurve: "P-256" }) });
    await deploy("13.0.1-dev.1", "1");
    expect(await stone()).toMatchObject({ version: DATED, sha256: runtime.sha256 });
    expect(await stone(old)).toBeNull();
  });

  it("どちらの配布キーの署名とも合わない値には、署名し直さない", async () => {
    await deploy(null, "0", { version: DATED });
    const forged = w.state.release;
    w.state.signing = generateKeyPairSync("ec", { namedCurve: "P-256" });
    await deploy("13.0.1-dev.1", "1");
    expect(w.state.release).toBe(forged);
  });

  it("番号を取れない反映は年月日の番号のまま続き、指し先を変えずに、その版が次の踏み台になる", async () => {
    await deploy(null, "0", { version: DATED });
    await deploy("13.0.1-dev.1", "1");
    const { runtime } = await deploy(null, "2", { version: "2027.101.900" });
    expect([w.state.channel, w.state.channelRuntime]).toEqual(["1", "13.0.1-dev.1"]);
    await deploy("13.0.1-dev.2", "3");
    expect(await stone()).toMatchObject({ version: "2027.101.900", sha256: runtime.sha256 });
  });

  it("番号を取れない反映で署名もできなければ、前の踏み台を保つ", async () => {
    await deploy(null, "0", { version: DATED });
    await deploy("13.0.1-dev.1", "1");
    await deploy(null, "2", { version: "2027.101.900", rules: false });
    await deploy("13.0.1-dev.2", "3");
    expect(await stone()).toMatchObject({ version: DATED });
  });
});
