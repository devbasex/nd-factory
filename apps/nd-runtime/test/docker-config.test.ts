import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createIsolatedDockerRunner, prepareDockerConfig } from "../src/docker-config.ts";

// nd ランタイムがイメージを組み立てて取るときの、専用の Docker の設定（session-images.md の「イメージ」）

let root: string;
let home: string;
let userDir: string;
const USER_CONFIG = {
  // 作り物の認証情報。どれも引き継がない
  auths: { "https://index.docker.io/v1/": { auth: "ZXhhbXBsZTpleGFtcGxl" } },
  credsStore: "hang",
  credHelpers: { "ghcr.io": "hang" },
  currentContext: "desktop-linux",
  proxies: { default: { httpProxy: "http://proxy.example.com:3128" } },
  cliPluginsExtraDirs: ["/opt/example/cli-plugins"],
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-docker-config-"));
  home = join(root, "home");
  userDir = join(home, ".docker");
  await mkdir(join(userDir, "contexts", "meta"), { recursive: true });
  await writeFile(join(userDir, "config.json"), JSON.stringify(USER_CONFIG));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("prepareDockerConfig", () => {
  it("認証情報を持たない設定を作り、接続先（context）・プロキシ・プラグインの置き場は利用者のものを引き継ぐ。利用者の設定は変えない", async () => {
    const before = await readFile(join(userDir, "config.json"), "utf8");
    const dir = await prepareDockerConfig(join(root, "state"), {}, home);
    const config = JSON.parse(await readFile(join(dir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(config).toEqual({
      currentContext: "desktop-linux",
      proxies: USER_CONFIG.proxies,
      cliPluginsExtraDirs: [join(userDir, "cli-plugins"), "/opt/example/cli-plugins"],
    });
    expect(await readlink(join(dir, "contexts"))).toBe(join(userDir, "contexts"));
    expect(await readFile(join(userDir, "config.json"), "utf8")).toBe(before);
  });

  it("DOCKER_CONFIG の置き場を利用者の設定として読む。設定も context も無ければ、プラグインの置き場だけを持つ", async () => {
    const other = join(root, "other");
    const dir = await prepareDockerConfig(join(root, "state"), { DOCKER_CONFIG: other }, home);
    expect(JSON.parse(await readFile(join(dir, "config.json"), "utf8"))).toEqual({ cliPluginsExtraDirs: [join(other, "cli-plugins")] });
    await expect(lstat(join(dir, "contexts"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("createIsolatedDockerRunner", () => {
  it("専用の設定を DOCKER_CONFIG に渡して docker を打つ", async () => {
    const bin = join(root, "bin");
    await mkdir(bin);
    // 偽の docker。受け取った設定の置き場と、その中の config.json を出す
    await writeFile(join(bin, "docker"), '#!/bin/sh\necho "$DOCKER_CONFIG"\ncat "$DOCKER_CONFIG/config.json"\n');
    await chmod(join(bin, "docker"), 0o755);
    const state = join(root, "state");
    const run = createIsolatedDockerRunner(state, { PATH: `${bin}:/usr/bin:/bin` }, home);
    const result = await run(["build", "."]);
    expect(result.code).toBe(0);
    const [dir, ...json] = result.stdout.split("\n");
    expect(dir).toBe(join(state, "docker-config"));
    const config = JSON.parse(json.join("\n")) as Record<string, unknown>;
    for (const key of ["auths", "credsStore", "credHelpers"]) expect(config).not.toHaveProperty(key);
  });
});
