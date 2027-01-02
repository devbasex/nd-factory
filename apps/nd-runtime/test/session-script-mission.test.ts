import { execFile, spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { scriptPlaces } from "./fixtures/container-files.ts";
import { SES } from "./fixtures/fake-docker.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { SCRIPT_TIMEOUT, type Spawned, spawned, spawnedAs } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  it("start: ミッションのセッションの git と gh を差し替えず、仲立ち向けの環境変数を渡さない（#2420）", async () => {
    const given = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`] });
    expect(Object.keys(given.environment).filter((name) => name.startsWith("GH_"))).toEqual(Object.keys(env).filter((name) => name.startsWith("GH_") && given.environment[name] === env[name]));
    expect(await readFile(join(root, ".gitconfig"), "utf8").catch(() => "")).not.toContain("insteadOf");
  });

  it("start: ミッションのセッションでも本人の MCP の設定を残し、読み込みを止める引数を渡さない（#2416）", async () => {
    const mcpServers = { acme: { type: "http", url: "https://mcp.example.com" } };
    const { args, environment } = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "no", "", `mission/${SES}`], claude: { mcpServers } });
    // 本人の設定は HOME の .claude.json にある。信頼の印を書き足しても消さない
    expect(environment["HOME"]).toBe(root);
    expect(JSON.parse(await readFile(join(root, ".claude.json"), "utf8"))).toEqual({ mcpServers, projects: { [join(root, "web")]: { hasTrustDialogAccepted: true } } });
    expect(args.filter((arg) => /^--(strict-mcp-config|setting-sources|tools|disallowed-?tools|bare|safe-mode)/i.test(arg))).toEqual([]);
  });

  describe("ミッションのセッションの、テーマの資料の置き場（#2681）", () => {
    const MISSION = ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`];
    const guideOf = (args: readonly string[]): string => args[args.indexOf("--append-system-prompt") + 1] ?? "";

    it("start: 資料は theme.md と同じフォルダの Markdown に作り、theme.md からリンクし、どちらも ndf-home に push すると案内する", async () => {
      const line = guideOf((await spawned({ more: MISSION })).args).split("\n").find((text) => text.startsWith("- テーマの資料"));
      for (const part of [/theme\.md と同じフォルダの Markdown のファイル/, /theme\.md の本文から.*リンクし/, /資料と theme\.md の両方を.*ndf-home に push する/]) expect(line).toMatch(part);
    });

    it("start: MCP・コネクタ・claude.ai の道具を断つ環境変数を渡さず、使うことを禁じる文を案内に置かない", async () => {
      await writeFile(join(root, "onboarding.json"), "{}");
      await mkdir(join(root, "mission-scenarios"));
      const { args, environment } = await spawned({ more: MISSION, vars: { ND_ONBOARDING: join(root, "onboarding.json"), ND_MISSION_SCENARIOS: join(root, "mission-scenarios") } });
      expect(environment["ENABLE_CLAUDEAI_MCP_SERVERS"]).toBeUndefined();
      const about = guideOf(args).split(/[。\n]/).filter((text) => /MCP|コネクタ|claude\.ai|Claude Docs|artifact/i.test(text));
      // 1 つも拾えなければ、下の確かめが空振りになる
      expect(about).not.toEqual([]);
      expect(about.filter((text) => /ない|ません|禁|避け|やめ|断/.test(text))).toEqual([]);
    });
  });

  it("start: 開発へ移る手順の入口は、手順書を置いたときだけ案内に載せ、外へは gh で直に写さずコマンド development で書くと案内する（#3891）", async () => {
    const scenarios = join(root, "mission-scenarios");
    const guide = async () => {
      const { args } = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`], vars: { ND_MISSION_SCENARIOS: scenarios } });
      return args[args.indexOf("--append-system-prompt") + 1] ?? "";
    };
    await mkdir(join(scenarios, "skills", "setup"), { recursive: true });
    expect(await guide()).not.toMatch(/start-development|nd-runtime\.mjs development/);
    await mkdir(join(scenarios, "skills", "start-development"));
    const given = await guide();
    expect(given).toContain("nd-factory:start-development");
    expect(given).toMatch(/必ずコマンド node \/opt\/nd-session\/nd-runtime\.mjs development で行う。gh で直に写さない/);
  });

  it("start: 案内がどれだけ長くても、中継へは見分ける行だけを渡す。tmux は約 16 KB を超えるコマンドを断る", async () => {
    await writeFile(join(root, "onboarding.json"), "{}");
    const { given, args } = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`], vars: { ND_ONBOARDING: join(root, "onboarding.json") } });
    const butler = (await spawnedAs("butler")) as Spawned;
    const bytes = (list: readonly string[]): number => Buffer.byteLength(list.join(" "));
    // 作り直した後の案内は上限を超える長さがあり、オンボーディングの進め方まで届く
    expect(bytes(args)).toBeGreaterThan(16_384);
    expect(args[args.indexOf("--append-system-prompt") + 1]).toContain("オンボーディングである");
    for (const line of [given, butler.given]) expect(bytes(line)).toBeLessThan(2_048);
  });

  it("start: Docker を使えない理由があるときだけ、ミッションのセッションの案内に 1 回載せる（#2837）", async () => {
    const more = ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`];
    const vars = { ND_DOCKER_PROBLEM: join(root, "docker-problem.json") };
    const guide = async () => {
      const { args } = await spawned({ more, vars });
      return args[args.indexOf("--append-system-prompt") + 1] ?? "";
    };
    expect(await guide()).not.toContain("このセッションでは Docker を使えない");
    await writeFile(vars.ND_DOCKER_PROBLEM, JSON.stringify({ text: "newuidmap: Operation not permitted" }));
    const given = await guide();
    expect(given.split("このセッションでは Docker を使えない")).toHaveLength(2);
    expect(given).toContain("newuidmap: Operation not permitted");
  });

  it("start: ミッションのセッションに、共有文書・手元の Chrome・Dockerfile・再起動・担当者・Docker と ndf run の説明を渡し、案内を作り直しても残す（#2422）", async () => {
    await writeFile(join(root, "project-image.json"), JSON.stringify({ code: "build_failed", text: "" }));
    const vars = { ND_PROJECT_IMAGE: join(root, "project-image.json") };
    const { args } = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`], vars });
    const given = args[args.indexOf("--append-system-prompt") + 1] ?? "";
    // `claude` の入口は、中継が使い回す引数の案内を、控えから作り直す
    const real = join(root, "bin", "claude-real");
    await writeFile(real, `#!/bin/bash\nprintf '%s\\0' "$@"\n`, { mode: 0o755 });
    const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
    const rebuilt = await new Promise<string>((resolve, reject) =>
      execFile("bash", [script, "claude", "claude", "--append-system-prompt", given], { env: { PATH: env["PATH"] ?? "", HOME: root, ...scriptPlaces(root), ND_WORK: root, ND_SECRETS: join(root, "none"), ND_CLAUDE_REAL: real, ...vars } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))),
    );
    for (const guide of [given, rebuilt]) {
      for (const part of [/nd-doc publish/, /nd-browser connect/, /nd-app up は、.*今のコードを写/, /nd-app remove はデータも消し/, /「アプリを開く」で開いたタブは、nd-browser connect でつないで同じタブを操作する。別のタブを開く前に、.*タブを探し/, /\.ndf\/session\.Dockerfile/, /共通のイメージで始まった（理由: build_failed）/, /ndf-ask:session-restart/, /Issue を作るときは、本人を担当者に付ける.*--assignee @me.*利用者がほかの担当者を挙げたら、それに従う/, /nd-session-message/, /Docker・ndf run・ndf supervisor を、開発のセッションと同じに使える/, new RegExp(`始まりのブランチは mission/${SES}。`), /theme\.md で、このセッションのテーマの ID は thm_01890a5d-ac96-774b-bcce-0000000000c2 である/]) expect(guide).toMatch(part);
      expect(guide).not.toMatch(/ndf supervisor は使わない/);
      expect(guide.split("\n").filter((line) => line.startsWith("- Issue を作るときは"))).toHaveLength(1);
    }
  });

  it("start: ミッションの証明の宛先が置いてあるときだけ、nd-factory の API の呼び方を案内する（#2506）", async () => {
    const secrets = join(root, "secrets");
    const guideOf = async () => {
      const { args } = await spawned({ vars: { ND_SECRETS: secrets } });
      return args[args.indexOf("--append-system-prompt") + 1] ?? "";
    };
    expect(await guideOf()).not.toContain("nd-factory の API");
    await mkdir(join(secrets, "mission"), { recursive: true });
    await writeFile(join(secrets, "mission", "api"), "https://api.example.com");
    const guide = await guideOf();
    expect(guide).toContain(`-H @${secrets}/mission/header`);
    expect(guide).toContain("https://api.example.com/v1/");
  });

  it("start: 相談では、テーマと、本人のログインで push することと、Web の検索と閲覧を使えることを案内する（#818・#2415）", async () => {
    const { args } = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c1"] });
    const guide = args[args.indexOf("--append-system-prompt") + 1];
    for (const part of [/thm_01890a5d-ac96-774b-bcce-0000000000c1/, /本人の GitHub のログインで直に動く。.*push する/, /WebSearch.*WebFetch.*使える/, /「ターミナル」/]) expect(guide).toMatch(part);
    expect(guide).not.toMatch(/Web を使わない|nd-doc/);
  });

  describe.each([
    ["ミッションシナリオ（#2199）", "mission-scenarios", "ND_MISSION_SCENARIOS"],
    ["開発のセッションの Skill（#3986）", "session-skills", "ND_SESSION_SKILLS"],
  ])("手順書のプラグインを置く: %s", (_name, step, variable) => {
    const place = (files: Record<string, string>): { status: number | null; dir: string } => {
      const dir = join(root, step);
      const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
      return { status: spawnSync("bash", [script, step], { input: JSON.stringify(files), env: { PATH: env["PATH"] ?? "", [variable]: dir } }).status, dir };
    };

    it("書く許可をどれにも残さない。置き直すと前のものを残さず、空なら消す", async () => {
      const { status, dir } = place({ "skills/old/SKILL.md": "古い" });
      expect(status).toBe(0);
      expect(place({ "skills/setup/SKILL.md": "手順\n" }).status).toBe(0);
      const paths = ["", ...(await readdir(dir, { recursive: true }))];
      expect(paths).toEqual(["", "skills", "skills/setup", "skills/setup/SKILL.md"]);
      for (const path of paths) expect((await stat(join(dir, path))).mode & 0o222, path).toBe(0);
      expect(await readFile(join(dir, "skills/setup/SKILL.md"), "utf8")).toBe("手順\n");
      expect(place({}).status).toBe(0);
      await expect(stat(dir)).rejects.toThrow("ENOENT");
    });
  });
});
