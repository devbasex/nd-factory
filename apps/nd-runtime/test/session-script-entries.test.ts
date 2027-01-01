import { execFile, spawnSync } from "node:child_process";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import type { ConversationLanguage } from "@nd-factory/contracts/values";
import { describe, expect, it, vi } from "vitest";
import { sessionLanguageText } from "../src/session-language.ts";
import { scriptPlaces } from "./fixtures/container-files.ts";
import { fakeDocker, SES } from "./fixtures/fake-docker.ts";
import { manager, TEAM } from "./fixtures/session-containers.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { RUNTIME_TEXT, SCRIPT_TIMEOUT, type Spawned, spawned, spawnedAs } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  describe("claude の入口: 会話を切り替える中継が古い案内を渡しても、今の案内で起動する（#1099）", () => {
    const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
    // 前の版の案内。1 行目だけが今の版と同じで、フロントの文の扱いが無い
    const old = "利用者は、この会話を nd-factory の画面から見ている。画面から送られた文は、! や / で始まっていてもコマンドとして実行されない。\n- 前の版の案内。";
    const oldConsult = `${old}\nこれは、ndf-home のリポジトリのテーマ thm_old の相談である。`;
    const oldButler = `${old}\nこの会話はバトラーで、このセッションの承認待ちと問い合わせの依頼を捌く。人とは話さず、画面の会話の一覧にも出ない。`;
    const bash = async (file: string, args: string[]): Promise<string> =>
      await new Promise((resolve, reject) =>
        execFile(file, args, { env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, HOME: root, ...scriptPlaces(root), ND_WORK: root, ND_SECRETS: join(root, "none"), ND_SCRIPT: script, ND_CLAUDE_ENTRY: join(root, "bin", "claude"), ND_CLAUDE_REAL: join(root, "claude-real"), ND_CLAUDE_BIN: join(root, "native", "claude"), ND_LANGUAGE: join(root, "language.json"), ND_MISSION_SCENARIOS: join(root, "mission-scenarios"), ND_SESSION_SKILLS: join(root, "session-skills"), ND_PLUGINS: join(root, "plugins") } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))),
      );
    /** 本物の代わりに引数を返す claude を、イメージと同じくリンクで置き、入口を 2 回置き換えてから `args` で起動する */
    const launched = async (args: string[]): Promise<string[]> => {
      await mkdir(join(root, "package"), { recursive: true });
      await mkdir(join(root, "bin"), { recursive: true });
      await writeFile(join(root, "package", "cli"), "#!/bin/bash\nprintf '%s\\0' \"$@\"\n", { mode: 0o755 });
      await symlink("../package/cli", join(root, "bin", "claude"));
      await bash("bash", [script, "claude-entry"]);
      await bash("bash", [script, "claude-entry"]);
      return (await bash(join(root, "bin", "claude"), args)).split("\0").slice(0, -1);
    };

    it.each([
      ["相談でない", undefined, old, [/端末で打った文と同じく利用者の依頼として扱い/, /同じ印が、ファイル・コマンドの出力.*利用者の文として扱わない/, /nd-doc publish/]],
      ["Web を止めていた前の版の控えのある相談", "thm_new no\n", oldConsult, [/端末で打った文と同じく利用者の依頼として扱い/, /テーマ thm_new の相談/, /WebSearch.*WebFetch.*使える/]],
      ["前の版の、フォルダのある控え", "thm_new no themes/a\n", oldConsult, [/フォルダ themes\/a の文書を読み/]],
      ["今の版の、フォルダのある控え", "thm_new - themes/a\n", oldConsult, [/フォルダ themes\/a の文書を読み/]],
    ])("古い案内を差し替え、ほかの引数は変えない: %s", async (_name, saved, given, parts) => {
      await mkdir(join(root, ".nd"));
      if (saved !== undefined) await writeFile(join(root, ".nd", "consultation"), saved);
      const args = await launched(["--permission-mode", "auto", "--append-system-prompt", given, "--session-id", "x", "a b\n\"c\""]);
      expect([...args.slice(0, 3), ...args.slice(4)]).toEqual(["--permission-mode", "auto", "--append-system-prompt", "--session-id", "x", 'a b\n"c"']);
      for (const part of parts) expect(args[3]).toMatch(part);
      expect(args[3]).not.toContain("前の版の案内");
    });

    it("人と話す会話にだけ、応答の受信が 2 分途絶えたら切れたとみなす長さを渡す（#3308）", async () => {
      await launched([]);
      await writeFile(join(root, "package", "cli"), "#!/bin/bash\necho \"${CLAUDE_BYTE_STREAM_IDLE_TIMEOUT_MS-なし}\"\n", { mode: 0o755 });
      expect(await bash(join(root, "bin", "claude"), ["--append-system-prompt", old])).toBe("120000\n");
      expect(await bash(join(root, "bin", "claude"), ["-p", "--append-system-prompt", "あなたは開発者です。"])).toBe("なし\n");
    });

    it("npm の本体を指していた前のコンテナでも、最新にした本体があれば、入口はそれを起動する（#1363）", async () => {
      expect(await launched(["auth"])).toEqual(["auth"]);
      await mkdir(join(root, "native"));
      await writeFile(join(root, "native", "claude"), "#!/bin/bash\necho native\n", { mode: 0o755 });
      await bash("bash", [script, "claude-entry"]);
      expect(await bash(join(root, "bin", "claude"), ["auth"])).toBe("native\n");
    });

    it("相談の材料の写しがあれば、置き場と読んだ時刻を案内に入れる（#820）", async () => {
      await mkdir(join(root, ".nd", "materials"), { recursive: true });
      await writeFile(join(root, ".nd", "consultation"), "thm_new no\n");
      await writeFile(join(root, ".nd", "materials", "README.md"), "# 材料の写し\n\n2026-12-19T03:04:05.000Z に読んだ写しである。相談を再開すると読み直す。\n");
      const args = await launched(["--append-system-prompt", oldConsult]);
      expect(args[1]).toContain(`${root}/.nd/materials/ にある。2026-12-19T03:04:05.000Z に読んだ写しである。相談を再開すると読み直す。 先に README.md を読む。`);
    });

    it.each([
      ["裏の実行が渡す別のシステムプロンプト", ["-p", "--append-system-prompt", "あなたは開発者です。"]],
      ["テーマの控えの無い相談", ["--append-system-prompt", oldConsult]],
      ["案内の無い起動", ["auth", "status"]],
    ])("変えずに渡す: %s", async (_name, args) => {
      expect(await launched(args)).toEqual(args);
    });

    describe("許可のモード（#1126）", () => {
      const accept = async (value: unknown): Promise<void> => {
        await mkdir(join(root, ".claude"), { recursive: true });
        await writeFile(join(root, ".claude", "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: value }));
      };
      const modeOf = (args: readonly string[]): string | undefined => args[args.indexOf("--permission-mode") + 1];

      it.each([
        ["前の版が auto で始めた中継も、許可の確かめを外す", true, "auto", old, "bypassPermissions"],
        ["控えの無い相談も同じ", true, "auto", oldConsult, "bypassPermissions"],
        ["受け入れの設定が無ければ、確認の画面で止まらないよう auto にする", false, "bypassPermissions", old, "auto"],
      ])("会話: %s", async (_name, accepted, mode, given, expected) => {
        await accept(accepted);
        expect(modeOf(await launched(["--permission-mode", mode, "--append-system-prompt", given, "--resume", "x"]))).toBe(expected);
      });

      it.each([
        ["Bash を使う担当は、確かめを外す", ["--tools", "Read,Edit,Bash", "--permission-mode", "acceptEdits", "依頼"], "bypassPermissions"],
        ["読むだけの担当は変えない", ["--tools", "Read,Grep,Glob", "--permission-mode", "acceptEdits", "依頼"], "acceptEdits"],
        ["名前に Bash を含む別の道具だけの担当は変えない", ["--tools", "Read,BashOutput", "--permission-mode", "acceptEdits", "依頼"], "acceptEdits"],
        ["道具を使わない担当は変えない", ["--tools", "", "--permission-mode", "acceptEdits", "依頼"], "acceptEdits"],
        ["読める場所を限った担当は変えない", ["--tools", "Read,Bash", "--restricted", "--permission-mode", "dontAsk", "依頼"], "dontAsk"],
        ["使える道具を限らない起動は変えない", ["--allowed-tools", "Bash", "--permission-mode", "acceptEdits", "依頼"], "acceptEdits"],
      ])("ndf run の起動: %s", async (_name, args, expected) => {
        const got = await launched(["-p", ...args]);
        expect(modeOf(got)).toBe(expected);
        expect(got.filter((arg) => arg !== expected)).toEqual(["-p", ...args].filter((arg) => arg !== modeOf(args)));
      });
    });

    describe("ミッションシナリオ（#2199）", () => {
      const talk = ["--append-system-prompt", oldConsult, "--resume", "x"];
      it.each([
        ["置いてあるミッションのセッションの会話", true, true, talk, true],
        ["置いていない（トグルが Off）ミッションのセッションの会話", true, false, talk, false],
        ["ミッションのセッションでない会話", false, true, talk, false],
        ["ミッションのセッションの裏の起動", true, true, ["-p", "--append-system-prompt", "あなたは開発者です。"], false],
        ["ミッションのセッションの、会話でないコマンド", true, true, ["plugin", "list", "--json"], false],
      ])("--plugin-dir を付けるのは、手順書のあるミッションの会話だけ: %s", async (_name, mission, placed, given, expected) => {
        await mkdir(join(root, ".nd"));
        await writeFile(join(root, ".nd", "consultation"), "thm_new no\n");
        if (mission) await writeFile(join(root, ".nd", "mission"), `mission/${SES}\n`);
        if (placed) await mkdir(join(root, "mission-scenarios"));
        const args = await launched(given);
        expect(args.slice(0, 2).join(" ") === `--plugin-dir ${join(root, "mission-scenarios")}`).toBe(expected);
        expect(args.filter((arg) => arg === "--plugin-dir")).toHaveLength(expected ? 1 : 0);
      });
    });

    describe("設定の口の Skill（#3986）", () => {
      const talk = ["--append-system-prompt", old, "--resume", "x"];
      it.each([
        ["開発のセッションの、人が会話する Claude Code", false, true, talk, true],
        ["置いていない（トグルが Off）会話", false, false, talk, false],
        ["ミッションのセッションの会話", true, true, talk, false],
        ["バトラー", false, true, ["--append-system-prompt", oldButler, "--resume", "x"], false],
        ["ndf run のワーカー", false, true, ["-p", "--append-system-prompt", "あなたは開発者です。"], false],
        ["会話でないコマンド", false, true, ["plugin", "list", "--json"], false],
      ])("--plugin-dir を付けるのは、置いてある開発のセッションの、人が会話する Claude Code だけ: %s", async (_name, mission, placed, given, expected) => {
        await mkdir(join(root, ".nd"));
        if (mission) await writeFile(join(root, ".nd", "mission"), `mission/${SES}\n`);
        if (placed) await mkdir(join(root, "session-skills"));
        const args = await launched(given);
        expect(args.flatMap((arg, i) => (arg === "--plugin-dir" ? [args[i + 1]] : []))).toEqual(expected ? [join(root, "session-skills")] : []);
      });
    });

    describe("本人が入れたプラグイン（#2969）", () => {
      const talk = ["--append-system-prompt", old, "--resume", "x"];
      it.each([
        ["人が会話する Claude Code", true, talk, true],
        ["置き場の無い（トグルが Off）会話", false, talk, false],
        ["バトラー", true, ["--append-system-prompt", oldButler, "--resume", "x"], false],
        ["ndf run のワーカー", true, ["-p", "--append-system-prompt", "あなたは開発者です。"], false],
        ["案内を渡さない ndf run のワーカー", true, ["-p", "--tools", "Read,Edit,Bash", "--permission-mode", "acceptEdits", "依頼"], false],
        ["会話でないコマンド", true, ["plugin", "list", "--json"], false],
      ])("--plugin-dir を付けるのは、置き場があるときの、人が会話する Claude Code だけ: %s", async (_name, placed, given, expected) => {
        await mkdir(join(root, ".nd"));
        if (placed) await mkdir(join(root, "plugins"));
        const args = await launched(given);
        expect(args.flatMap((arg, i) => (arg === "--plugin-dir" ? [args[i + 1]] : []))).toEqual(expected ? [join(root, "plugins")] : []);
      });
    });

    describe("対話の言語（#1208）", () => {
      const placeLanguage = async (language: ConversationLanguage): Promise<void> => await writeFile(join(root, "language.json"), sessionLanguageText(language));

      it("人と話す会話は、選んだ言語を Claude Code の language 設定として渡し、ほかの引数は変えない", async () => {
        await placeLanguage("ja");
        const args = await launched(["--permission-mode", "auto", "--append-system-prompt", old, "--resume", "x"]);
        expect(args.slice(0, 2)).toEqual(["--settings", JSON.stringify({ language: "Japanese" })]);
        expect([...args.slice(2, 5), ...args.slice(6)]).toEqual(["--permission-mode", "auto", "--append-system-prompt", "--resume", "x"]);
      });

      it("ミッションのセッションの会話に渡す設定も言語だけで、MCP・コネクタ・claude.ai の道具を断つ設定と引数を足さない（#2681）", async () => {
        await placeLanguage("ja");
        await mkdir(join(root, ".nd"));
        await writeFile(join(root, ".nd", "consultation"), "thm_new -\n");
        await writeFile(join(root, ".nd", "mission"), `mission/${SES}\n`);
        const args = await launched(["--append-system-prompt", oldConsult, "--resume", "x"]);
        expect([...args.slice(0, 3), ...args.slice(4)]).toEqual(["--settings", JSON.stringify({ language: "Japanese" }), "--append-system-prompt", "--resume", "x"]);
      });

      it("言語を置いていなければ、設定を渡さない", async () => {
        expect(await launched(["--append-system-prompt", old, "--resume", "x"])).not.toContain("--settings");
      });

      it("ndf run など裏の起動には、言語を渡さない", async () => {
        await placeLanguage("en");
        const args = ["-p", "--append-system-prompt", "あなたは開発者です。"];
        expect(await launched(args)).toEqual(args);
      });
    });

    it("start が渡す案内は、差し替えても同じになる（相談のテーマと、theme.md の案を置くフォルダも）", async () => {
      await mkdir(join(root, ".claude"), { recursive: true });
      await writeFile(join(root, ".claude", "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
      const { args } = await spawned({ more: ["thm_01890a5d-ac96-774b-bcce-0000000000c1", "themes/a"] });
      const given = args.slice(args.indexOf("--") + 1);
      expect(await launched(given)).toEqual(given);
    });

    it("バトラーの古い案内も、今のセッションの案内と捌きの案内に差し替え、許可のモードは会話と同じにする（#1446）", async () => {
      await mkdir(join(root, ".nd"));
      await writeFile(join(root, ".nd", "consultation"), "  \n");
      await mkdir(join(root, ".claude"), { recursive: true });
      await writeFile(join(root, ".claude", "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
      const given = `${oldButler}\n- 前の版の捌きの案内。`;
      const args = await launched(["--permission-mode", "auto", "--append-system-prompt", given]);
      const guide = args[args.indexOf("--append-system-prompt") + 1] ?? "";
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("bypassPermissions");
      for (const part of [/端末で打った文と同じく利用者の依頼として扱い/, /この会話はバトラーで/, /nd-approvals answer・escalate・withdraw/]) expect(guide).toMatch(part);
      expect(guide).not.toMatch(/前の版/);
    });

    it("start が渡すバトラーの案内は、差し替えても同じになる（#1446）", async () => {
      await mkdir(join(root, ".claude"), { recursive: true });
      await writeFile(join(root, ".claude", "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }));
      await spawned();
      const { args } = (await spawnedAs("butler")) as Spawned;
      const given = args.slice(args.indexOf("--") + 1);
      expect(await launched(given)).toEqual(given);
    });
  });

  it("ndf-entry: ndf は、入っているプラグインの版を呼ぶ。プラグインが新しくなれば、次から新しい版になる（#810）", async () => {
    const entry = join(root, "ndf");
    const plugins = join(root, ".claude", "plugins");
    await mkdir(plugins, { recursive: true });
    const sh = async (args: string[]): Promise<string> =>
      await new Promise((resolve, reject) => execFile("bash", args, { env: { PATH: env["PATH"] ?? "", HOME: root, ND_NDF_ENTRY: entry } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))));
    await sh([fileURLToPath(new URL("../session/session.sh", import.meta.url)), "ndf-entry"]);
    for (const version of ["12.2.9", "12.3.17"]) {
      const installPath = join(root, version);
      await mkdir(join(installPath, "bin"), { recursive: true });
      await writeFile(join(installPath, "bin", "ndf"), `#!/bin/sh\necho "${version} $*"\n`, { mode: 0o755 });
      await writeFile(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "ndf@ai-plugins": [{ scope: "user", installPath }] } }));
      expect(await sh(["-c", '"$ND_NDF_ENTRY" relay ls'])).toBe(`${version} relay ls\n`);
    }
    // 管理の設定が ndf を有効にすると、Claude Code は導入の記録の範囲を managed に変える。イメージの古い版へ落ちない
    const record = async (rows: readonly object[]): Promise<void> => await writeFile(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "ndf@ai-plugins": rows } }));
    const older = { installPath: join(root, "12.2.9"), lastUpdated: "2026-12-27T00:00:00.000Z" };
    const newer = { installPath: join(root, "12.3.17"), lastUpdated: "2026-12-28T00:00:00.000Z" };
    await record([{ scope: "managed", ...newer }]);
    expect(await sh(["-c", '"$ND_NDF_ENTRY" relay ls'])).toBe("12.3.17 relay ls\n");
    // 両方あれば後に更新した方で、プロジェクトだけの導入は見ない
    await record([{ scope: "managed", ...newer }, { scope: "user", ...older }, { scope: "project", ...older, lastUpdated: "2026-12-29T00:00:00.000Z" }]);
    expect(await sh(["-c", '"$ND_NDF_ENTRY" relay ls'])).toBe("12.3.17 relay ls\n");
  });

  it("approvals-entry: nd-approvals は、作業場所によらず、hook と同じ nd ランタイムの写しの nd-approvals を呼ぶ（#1372）", async () => {
    const entry = join(root, "nd-approvals");
    const runtime = join(root, ".nd", "home", ".local", "state", "nd-runtime", "nd-runtime.mjs");
    await mkdir(dirname(runtime), { recursive: true });
    await writeFile(runtime, RUNTIME_TEXT("copy"));
    const sh = async (args: string[], cwd?: string): Promise<string> =>
      await new Promise((resolve, reject) => execFile("bash", args, { ...(cwd === undefined ? {} : { cwd }), env: { PATH: env["PATH"] ?? "", HOME: root, ND_WORK: root, ND_APPROVALS_ENTRY: entry } }, (error, stdout) => (error === null ? resolve(stdout) : reject(error))));
    await sh([fileURLToPath(new URL("../session/session.sh", import.meta.url)), "approvals-entry"]);
    await mkdir(join(root, "elsewhere"));
    expect(await sh(["-c", '"$ND_APPROVALS_ENTRY"'], join(root, "elsewhere"))).toBe("copy nd-approvals\n");
    // 「ndf-home」の相談で使う nd-secret-transfer も、同じ場所に置く（#1505）
    expect(await sh([join(root, "nd-secret-transfer"), "scan"], join(root, "elsewhere"))).toBe("copy nd-secret-transfer scan\n");
    // ミッションのセッションで使う nd-settings も、同じ場所に置く（#2078）
    expect(await sh([join(root, "nd-settings"), "show"], join(root, "elsewhere"))).toBe("copy nd-settings show\n");
    // 接続の確認の nd-secret-check も、同じ場所に置く（#2549）
    expect(await sh([join(root, "nd-secret-check"), "openai"], join(root, "elsewhere"))).toBe("copy nd-secret-check openai\n");
    // ストレージの片付けの依頼に返す nd-storage も、同じ場所に置く（#1764）
    expect(await sh([join(root, "nd-storage"), "kept", "st-0123456789"], join(root, "elsewhere"))).toBe("copy nd-storage kept st-0123456789\n");
    // 別のセッションへ指示を送る nd-session-message も、同じ場所に置く（#2080）
    expect(await sh([join(root, "nd-session-message"), "S12", "--no-name"], join(root, "elsewhere"))).toBe("copy nd-session-message S12 --no-name\n");
    // 伝えられた問題を起票する nd-report-issue も、同じ場所に置く（#3029）
    expect(await sh([join(root, "nd-report-issue"), "--check"], join(root, "elsewhere"))).toBe("copy nd-report-issue --check\n");
    // PC の Chrome へつなぐ nd-browser も、同じ場所に置く（#2263）
    expect(await sh([join(root, "nd-browser"), "status"], join(root, "elsewhere"))).toBe("copy nd-browser status\n");
    // 機能の使われ方を読む nd-feature-usage も、同じ場所に置く（#2635）
    expect(await sh([join(root, "nd-feature-usage"), "usage.json"], join(root, "elsewhere"))).toBe("copy nd-feature-usage usage.json\n");
    // nd ランタイムのログと状態を読む nd-diagnose も、同じ場所に置く（#2875）
    expect(await sh([join(root, "nd-diagnose"), "logs", "--since", "2h"], join(root, "elsewhere"))).toBe("copy nd-diagnose logs --since 2h\n");
    // AWS のプロファイルを足す nd-aws-profile は、nd ランタイムでなく session.sh の手順を打つ（#2452）
    expect(await sh([join(root, "nd-aws-profile"), "--help"], join(root, "elsewhere"))).toContain("usage: nd-aws-profile");
    // Redmine を走査する nd-ticket-scan も、session.sh の手順を打つ。管理先が Redmine でなければ何も出さない（#2494）
    expect(await sh([join(root, "nd-ticket-scan"), "--once"], join(root, "elsewhere"))).toBe("");
  });

  describe("入口のコマンドの切り替え（#2104）", () => {
    /** 写しとイメージの版を置き（null なら置かない）、nd-doc・nd-approvals・nd-storage の入口をそれぞれ打つ */
    const callEntries = async (copy: string | null, image: string | null) => {
      const script = fileURLToPath(new URL("../session/session.sh", import.meta.url));
      const [runtime, imageRuntime, bin] = [join(root, ".nd/home/.local/state/nd-runtime/nd-runtime.mjs"), join(root, "image.mjs"), join(root, "bin")];
      await mkdir(dirname(runtime), { recursive: true });
      await mkdir(bin, { recursive: true });
      if (copy !== null) await writeFile(runtime, copy);
      if (image !== null) await writeFile(imageRuntime, image);
      const opts = { encoding: "utf8", env: { PATH: env["PATH"] ?? "", HOME: root, ND_WORK: root, ND_IMAGE_RUNTIME: imageRuntime, ND_APPROVALS_ENTRY: join(bin, "nd-approvals") } } as const;
      expect(spawnSync("bash", [script, "approvals-entry"], opts).status).toBe(0);
      // nd-doc の入口は、nd ランタイムがコンテナへ渡す文から作る
      const docker = fakeDocker();
      manager(docker).placeDocuments([{ session_id: SES, place: { web_origin: "https://nd.example.com", team_id: TEAM, project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo: null } }], [{ session_id: SES, state: "running" }]);
      const text = await vi.waitFor(() => docker.calls.flat().find((arg) => arg.startsWith("#!/bin/sh")) ?? Promise.reject(new Error("まだ置いていない")));
      await writeFile(join(bin, "nd-doc"), text.replace("/opt/nd-session/session.sh", `"${script}"`), { mode: 0o755 });
      return ["nd-doc", "nd-approvals", "nd-storage"].map((name) => {
        const done = spawnSync(join(bin, name), ["a b"], opts);
        return { name, status: done.status, stdout: done.stdout, stderr: done.stderr };
      });
    };

    it.each([
      ["中身の無い配布物", "export {};\n"],
      ["無い", null],
    ])("写しが動かなければ（%s）、イメージの版で動く", async (_name, copy) => {
      for (const { name, status, stdout } of await callEntries(copy, RUNTIME_TEXT("image"))) expect([status, stdout]).toEqual([0, `image ${name} a b\n`]);
    });

    it("写しもイメージの版も動かなければ、理由を出して 0 でない終了コードで終わる", async () => {
      for (const { name, status, stdout, stderr } of await callEntries("export {};\n", "export {};\n")) {
        expect([status, stdout]).toEqual([1, ""]);
        expect(stderr).toContain(`${name} を実行できません`);
      }
    });
  });
});
