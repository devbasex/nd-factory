import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { scriptPlaces } from "./fixtures/container-files.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { talkGuide } from "./fixtures/session-script.ts";

useSessionRoot();

it("セッションのコンテナにプラグインと対話の言語が置かれていても、置き場を向け直した session.sh は読まない（#3750）", async () => {
  // コンテナの /opt/nd-session の代わり。CI には無いので、既定の置き場をここにした session.sh の写しを打つ
  const placed = join(root, "opt");
  await mkdir(join(placed, "plugins"), { recursive: true });
  await writeFile(join(placed, "language.json"), JSON.stringify({ claude: "Japanese" }));
  await writeFile(join(root, "claude-real"), "#!/bin/bash\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
  const script = join(root, "session.sh");
  await writeFile(script, (await readFile(fileURLToPath(new URL("../session/session.sh", import.meta.url)), "utf8")).replaceAll("/opt/nd-session", placed));
  const guide = await talkGuide();
  const optionsOf = (places: Record<string, string>): string[] =>
    spawnSync("bash", [script, "claude", "claude", "--append-system-prompt", guide], {
      encoding: "utf8",
      env: { PATH: env["PATH"], HOME: root, ...places, ND_WORK: root, ND_SECRETS: join(root, "none"), ND_CLAUDE_REAL: join(root, "claude-real") },
    }).stdout.split("\0").filter((arg) => /^--[a-z-]+$/.test(arg));

  // 向け直さなければ読む（この確かめが空振りでないこと）
  expect(optionsOf({})).toEqual(["--plugin-dir", "--settings", "--append-system-prompt"]);
  expect(optionsOf(scriptPlaces(root))).toEqual(["--append-system-prompt"]);
});
