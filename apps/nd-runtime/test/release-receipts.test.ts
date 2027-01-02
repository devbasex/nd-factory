import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNTIME_FEATURES } from "@nd-factory/contracts/machine-endpoint";
import { DATA_FORMS } from "@nd-factory/contracts/data-form";
import type { ReleaseManifest } from "@nd-factory/contracts/release-manifest";
import type { ReleaseChannel } from "@nd-factory/contracts/values";
import { createClock } from "@nd-factory/core/clock";
import { signReleaseManifest } from "@nd-factory/core/release-manifest";
import { signRuntimeManifest } from "@nd-factory/core/runtime-manifest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Installation, makeInstallation } from "../../../packages/core/test/fakes/response-keys.ts";
import { loadSigner } from "../src/keystore.ts";
import { RUNTIME_FILE } from "../src/install.ts";
import { RECEIPTS_FILE } from "../src/release-receipts.ts";
import { sendFirstHeartbeat } from "../src/register.ts";
import { createRuntimeUpdater, watchUpdate } from "../src/runtime-update.ts";
import { readState, updateState } from "../src/state.ts";
import { createHarness, type Harness } from "./fixtures/run-harness.ts";
import { TOKEN } from "./support.ts";

// Release Manifest を受けてよい条件（docs/nd-factory/release-channels.md の「古い版を拒む守りを弱めない」。#3069）。
// 偽の API が Release Manifest を渡し、本物の更新の処理が入れ替えるか、理由を付けて断るかを見る

/** Release Manifest を受ける前の、踏み台の版 */
const STONE = "2026.1228.524";
const ORIGIN = "https://nd.example.com";
const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const contentOf = (version: string): string => `// nd-runtime ${version}\n`;

let h: Harness;
let api: Installation;
/** 今動いている版。入れ替えたら、常駐サービスが起こし直したものとして進む */
let version: string;
let files: Map<string, string>;
let logged: [string, unknown][];
let parts: (string | undefined)[];

beforeEach(async () => {
  h = await createHarness();
  api = await makeInstallation(createClock(() => h.clock.now()));
  await updateState(h.dir, (state) => ({ ...state, response_trust: { key: api.key } }));
  h.server.signer = api.sign;
  version = STONE;
  files = new Map();
  logged = [];
  parts = [];
  h.io.io.scriptPath = join(h.dir, RUNTIME_FILE);
  await writeFile(h.io.io.scriptPath, contentOf(STONE));
  // 常駐サービスの node の代わり。置いたファイルの 1 行目の版を名乗る
  h.io.io.exec = async (_command, args) => ({ code: 0, output: args[1] === "--version" ? `${contentVersion(await readFile(args[0]!, "utf8"))}\n` : "" });
});
afterEach(async () => {
  await h.cleanup();
});
const contentVersion = (content: string): string => content.trim().split(" ").at(-1)!;
const running = async (): Promise<string> => contentVersion(await readFile(join(h.dir, RUNTIME_FILE), "utf8"));
const receipts = async (): Promise<unknown> => JSON.parse(await readFile(join(h.dir, RECEIPTS_FILE), "utf8").catch(() => "null"));
const received = async (): Promise<unknown> => ((await receipts()) as { received: unknown } | null)?.received ?? null;

type Given = { runtime?: string; floor?: number; reads?: { from: number; to: number }; switched?: boolean; by?: Installation; body?: (jws: string) => string; wanted?: "auto" | null; content?: string };
const manifestOf = (channel: ReleaseChannel, sequence: number, { runtime = `12.0.${sequence}`, floor = 0, reads = DATA_FORMS.reads }: Given): ReleaseManifest => ({
  format: 1,
  number: channel === "dev" ? `12.0.${sequence}-dev.1` : `12.0.${sequence}`,
  channel,
  sequence,
  created_at: "2027-01-05T00:03:00Z",
  components: {
    service: { commit: "0".repeat(40) },
    runtime: { version: runtime, content: "1".repeat(64), sha256: sha256(contentOf(runtime)) },
    runtime_container: { version: runtime, content: "2".repeat(64), sha256: sha256(`${sequence}`), protocol: 7 },
    ndf: { version: "12.21.4", tag: "ndf--v12.21.4", commit: "3".repeat(40) },
    browser_extension: { version: "2027.105.903.41234" },
  },
  accepts: { front: [], runtime: [] },
  data: { writes: reads.to, reads },
  floors: { stable: floor, runtime: 1 },
});

/** 更新の受け渡しを 1 回行う。nd ランタイムを起こし直すたびと同じく、更新の処理は毎回作り直す */
async function step(): Promise<boolean> {
  const updater = createRuntimeUpdater({
    dir: h.dir,
    io: h.io.io,
    ctx: {
      dir: h.dir,
      version,
      signer: loadSigner("file", h.dir, {}),
      nowMs: h.clock.now,
      fetch: async (input, init) => (String(input).startsWith(ORIGIN) ? new Response(files.get(String(input)) ?? null, { status: files.has(String(input)) ? 200 : 404 }) : await fetch(input, init)),
    },
    busy: () => false,
    now: h.clock.now,
    sleep: async () => {},
    watch: () => {},
    container: { stale: () => false, keep: async () => undefined as never, update: async (offered) => void parts.push(offered?.sha256) },
    log: (name, fields) => void logged.push([name, fields]),
  });
  const done = await updater.step();
  if (done.kind === "restart") version = await running();
  return done.kind === "restart";
}

/** Release Manifest を 1 つ渡す。入れ替わったら真 */
async function hand(channel: ReleaseChannel, sequence: number, given: Given = {}): Promise<boolean> {
  const manifest = manifestOf(channel, sequence, given);
  const { runtime } = manifest.components;
  const jws = await signReleaseManifest((given.by ?? api).distribution, manifest);
  files.set(`${ORIGIN}/releases/${sequence}.jws`, given.body === undefined ? jws : given.body(jws));
  files.set(`${ORIGIN}/downloads/nd-runtime-${runtime.sha256.slice(0, 12)}.mjs`, given.content ?? contentOf(runtime.version));
  h.server.runtimeUpdate = { release: null, wanted: given.wanted === undefined ? "auto" : given.wanted, release_manifest: { version: runtime.version, url: `${ORIGIN}/releases/${sequence}.jws`, switched: given.switched ?? false } };
  return await step();
}
const refused = (): unknown => (logged.at(-1)?.[1] as { refused?: string }).refused;

/** 断られ、版も記録も変わらないことを見る */
async function expectRefused(reason: string | undefined, handing: () => Promise<boolean>): Promise<void> {
  const before = [await running(), await receipts()];
  expect(await handing()).toBe(false);
  expect(logged.at(-1)?.[0]).toBe("runtime_update_failed");
  expect(refused()).toBe(reason);
  expect([await running(), await receipts()]).toEqual(before);
}

it("使える機能 release_manifest を知らせる", () => {
  expect(RUNTIME_FEATURES).toContain("release_manifest");
});

describe("同じチャンネル", () => {
  it("番号の数が今の版より小さくても、通し番号が大きければ入れる", async () => {
    expect(await hand("dev", 1)).toBe(true);
    expect(version).toBe("12.0.1");
  });

  it.each([9, 10])("受けた最大が 10 のとき、通し番号 %i の版を入れない", async (sequence) => {
    await hand("dev", 10);
    await expectRefused("not_newer", () => hand("dev", sequence, { runtime: "13.0.0" }));
  });

  it("stable でも、受けた最大以下の通し番号の版を、本人の切り替えが示されていても入れない", async () => {
    await hand("stable", 10, { switched: true });
    await expectRefused("not_newer", () => hand("stable", 9, { switched: true }));
    expect(await hand("stable", 11)).toBe(true);
  });
});

describe("dev から stable へ", () => {
  it("本人の切り替えが示されなければ入れない", async () => {
    await hand("dev", 10, { floor: 5 });
    await expectRefused("not_switched", () => hand("stable", 11));
  });

  it("最後に受けた Release Manifest の floors.stable より前の stable は、切り替えが示されていても入れない", async () => {
    await hand("dev", 10, { floor: 5 });
    await expectRefused("below_stable_floor", () => hand("stable", 4, { switched: true }));
  });

  it("floors.stable と同じ通し番号なら、今の dev の版より小さくても入れる", async () => {
    await hand("dev", 10, { floor: 5 });
    expect(await hand("stable", 5, { switched: true })).toBe(true);
    expect(version).toBe("12.0.5");
  });

  it("stable で受けた最大より小さければ、floors.stable 以上でも入れない。同じなら入れる", async () => {
    await hand("stable", 8, { switched: true });
    await hand("dev", 10, { floor: 5 });
    await expectRefused("below_received", () => hand("stable", 7, { switched: true }));
    expect(await hand("stable", 8, { switched: true })).toBe(true);
  });
});

describe("stable から dev へ", () => {
  it("通し番号が今の版より大きく、dev で受けた最大と同じなら入れる", async () => {
    await hand("dev", 10, { floor: 5 });
    await hand("stable", 5, { switched: true });
    expect(await hand("dev", 10)).toBe(true);
  });

  it("今の版より大きくなければ入れない", async () => {
    await hand("stable", 10, { switched: true });
    await expectRefused("not_newer", () => hand("dev", 10, { runtime: "13.0.0" }));
  });

  it("今の版より大きくても、dev で受けた最大より小さければ入れない", async () => {
    await hand("dev", 10, { floor: 5 });
    await hand("stable", 5, { switched: true });
    await expectRefused("below_received", () => hand("dev", 9));
  });
});

describe("どのチャンネルでも", () => {
  it("状態ディレクトリの形を読めない版を、入れない", async () => {
    const reads = { from: DATA_FORMS.writes + 1, to: DATA_FORMS.writes + 1 };
    await expectRefused("data_unreadable", () => hand("dev", 2, { reads }));
    // 署名は合っているので、署名の問題とは知らせない（#4225）
    expect(h.server.updateReports.at(-1)).toMatchObject({ phase: "failed", problem: "version_refused" });
    await hand("dev", 3);
    await expectRefused("data_unreadable", () => hand("stable", 4, { reads, switched: true }));
  });

  it.each<[string, () => Promise<Given>]>([
    ["署名の無い", async () => ({ body: (jws) => jws.replace(/\.[^.]*$/, ".") })],
    ["中身を書き換えた", async () => ({ body: (jws) => jws.replace(/\.(.)/, (_, c: string) => `.${c === "A" ? "B" : "A"}`) })],
    ["JWS でない", async () => ({ body: () => "{}" })],
    ["別のキーで署名した", async () => ({ by: await makeInstallation(createClock(() => h.clock.now())) })],
  ])("%s Release Manifest の版は、通し番号が大きくても入れず、受けた最大の通し番号も変えない", async (_, given) => {
    await hand("dev", 1);
    const over = await given();
    await expectRefused(undefined, () => hand("dev", 99, over));
    expect(h.server.updateReports.at(-1)).toMatchObject({ phase: "failed", problem: "signature_invalid" });
    expect(await received()).toEqual({ stable: 0, dev: 1 });
  });

  it("配布物の SHA-256 が合わなければ入れず、受けたことにもしない", async () => {
    await hand("dev", 2);
    await expectRefused(undefined, () => hand("dev", 3, { content: "// すり替えた中身\n" }));
    expect(h.server.updateReports.at(-1)).toMatchObject({ problem: "digest_mismatch" });
    expect(await received()).toEqual({ stable: 0, dev: 2 });
  });

  it("記録を読めなければ、空とみなさずに断る", async () => {
    await writeFile(join(h.dir, RECEIPTS_FILE), "{");
    expect(await hand("dev", 2)).toBe(false);
    expect(await running()).toBe(STONE);
  });
});

describe("受けた通し番号の記録", () => {
  it("チャンネルごとに別々に残り、起動し直しても同じ値で比べる", async () => {
    await hand("stable", 8, { switched: true });
    await hand("dev", 10, { floor: 5 });
    // step は、起動し直したのと同じく、ファイルだけから読み直す
    expect(await received()).toEqual({ stable: 8, dev: 10 });
    await expectRefused("not_newer", () => hand("dev", 10, { runtime: "13.0.0" }));
    await expectRefused("below_received", () => hand("stable", 7, { switched: true }));
  });

  it("見張りが前の版へ戻しても下がらず、戻った版は、断られた番号より新しい版をまた受ける", async () => {
    await hand("dev", 9);
    await hand("dev", 10);
    await watchUpdate(h.dir, h.io.io, async () => {});
    version = await running();
    expect(version).toBe("12.0.9");
    expect(await received()).toEqual({ stable: 0, dev: 10 });
    await expectRefused("not_newer", () => hand("dev", 10));
    expect(await hand("dev", 11)).toBe(true);
  });

  it("stable へ替えた版から戻されたら、今の版を dev とみなす", async () => {
    await hand("dev", 10, { floor: 5 });
    await hand("stable", 6, { switched: true });
    await watchUpdate(h.dir, h.io.io, async () => {});
    version = await running();
    await expectRefused("not_switched", () => hand("stable", 12));
  });

  it("本体の中身が同じ Release Manifest は、入れ替えずに記録とコンテナの部分だけを進める", async () => {
    await hand("dev", 1, { runtime: "12.0.1" });
    expect(await hand("dev", 2, { runtime: "12.0.1", floor: 1, wanted: null })).toBe(false);
    expect(await received()).toEqual({ stable: 0, dev: 2 });
    expect(parts).toEqual([sha256("2")]);
    // 今の Release Manifest をもう一度渡されても、コンテナの部分は確かめ直す。古いものでは戻さない
    await hand("dev", 2, { runtime: "12.0.1", wanted: null });
    await hand("dev", 1, { runtime: "12.0.1", wanted: null });
    expect(parts).toEqual([sha256("2"), sha256("2")]);
  });

  it("Release Manifest を受けた後は、番号の大きい年月日の版の正しい署名を送り返されても戻らない", async () => {
    await hand("dev", 1);
    const url = `${ORIGIN}/downloads/old.mjs`;
    files.set(url, contentOf(STONE));
    h.server.runtimeUpdate = { release: { version: STONE, url, manifest: await signRuntimeManifest(api.distribution, { version: STONE, sha256: sha256(contentOf(STONE)) }) }, wanted: "auto" };
    expect(await step()).toBe(false);
    expect(await running()).toBe("12.0.1");
  });

  it("登録し直すと、別の設置の番号と比べないよう数え直す", async () => {
    await hand("dev", 10);
    await sendFirstHeartbeat(h.dir, (await readState(h.dir))!, { api: h.server.origin, token: TOKEN, distributionKey: api.key }, h.io.io, { version, nowMs: h.clock.now });
    expect(await receipts()).toBeNull();
  });
});
