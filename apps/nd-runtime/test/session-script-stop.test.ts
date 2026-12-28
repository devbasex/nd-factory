import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SES } from "./fixtures/fake-docker.ts";
import { root, useSessionRoot } from "./fixtures/session-root.ts";
import { run, SCRIPT_TIMEOUT } from "./fixtures/session-script.ts";

useSessionRoot();

describe("session.sh", SCRIPT_TIMEOUT, () => {
  it("start: ミッションのセッションでも、落ちた計画を再開する。テーマの相談では何も続けない（#2422）", async () => {
    expect(await supervisor("supervisor queue", ["start", SES, "acme/web", "thm_01890a5d-ac96-774b-bcce-0000000000c2", "", `mission/${SES}`])).toEqual(["supervisor --resume --detach"]);
    await rm(join(root, "ran"));
    await writeFile(join(root, "ran"), "");
    expect(await supervisor("supervisor queue", ["start", SES, "acme/web", "thm_01890a5d-ac96-774b-bcce-0000000000c1"])).toEqual([""]);
  });

  /** 中継が動いている会話の、hook が書いたセッションファイル。無ければ、start が会話を起こし直す */
  const placeConversation = async (): Promise<void> => {
    await mkdir(join(root, SES, "sessions"), { recursive: true });
    await writeFile(join(root, SES, "sessions", "a.json"), '{"role":"organizer"}');
  };

  /** 改名の前の版は queue、後の版は supervisor と queue の両方を受ける。打った引数を残し、中断を求められたら中断済みにする */
  const supervisor = async (names: string, args: string[]): Promise<string[]> => {
    const bin = join(root, "bin");
    for (const dir of [bin, join(root, "web"), join(root, ".nd")]) await mkdir(dir, { recursive: true });
    await placeConversation();
    const ndf = `#!/bin/bash
case "$1" in
relay) [ "$2" != ls ] || echo '{"items":[{"name":"session","running":true}]}'; exit ;;
run) echo '{"items":[]}'; exit ;;
esac
[[ " ${names} " = *" $1 "* ]] || { echo '{"tool":"cli","status":"stopped","metrics":{}}'; exit 2; }
[ "$2" = --status ] || echo "$*" >> "${root}/ran"
[ "$2" != --pause ] || touch "${root}/paused"
state=running; [ ! -e "${root}/paused" ] || state=paused
echo '{"metrics":{"state":"'$state'","repos":["/work/web"],"runner":null}}'
`;
    await writeFile(join(bin, "ndf"), ndf, { mode: 0o755 });
    for (const name of ["sh", "node"]) await writeFile(join(bin, name), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
    expect(await run(args, "", undefined, { HOME: root, ND_RELAY: root, ND_SECRETS: join(root, "none") })).toBe(0);
    return (await readFile(join(root, "ran"), "utf8")).trim().split("\n");
  };

  it.each([
    ["改名の前", "queue", "queue"],
    ["改名の後", "supervisor queue", "supervisor"],
  ])("start・stop: %s NDF でも、落ちたキューを再開し、停止で中断する（#854）", async (_name, names, used) => {
    expect(await supervisor(names, ["start", SES, "acme/web"])).toEqual([`${used} --resume --detach`]);
    expect(await supervisor(names, ["stop", "acme/web", "1"])).toEqual([`${used} --resume --detach`, `${used} --pause --within 1`]);
  });

  it.each([
    ["イメージの中の版を指していれば、公開のリポジトリに替えてから更新する", { source: "directory", path: "/opt/ai-plugins" }, "plugin marketplace add https://github.com/devbasex/ai-plugins.git"],
    ["ほかの取得元なら、替えずに更新する", { source: "git", url: "https://example.com/fork.git" }, "plugin marketplace update ai-plugins"],
  ])("update-ndf: %s（#810）", async (_name, source, market) => {
    const bin = join(root, "bin");
    const plugins = join(root, ".claude", "plugins");
    const settings = join(root, ".claude", "settings.json");
    await mkdir(bin);
    await mkdir(plugins, { recursive: true });
    await writeFile(join(plugins, "known_marketplaces.json"), JSON.stringify({ "ai-plugins": { source } }));
    await writeFile(settings, JSON.stringify({ model: "opus", extraKnownMarketplaces: { "ai-plugins": { source } } }));
    for (const name of ["claude", "ndf"]) await writeFile(join(bin, name), `#!/bin/sh\necho "$*" >> "${root}/${name}.log"\n`, { mode: 0o755 });
    expect(await run(["update-ndf"], "", undefined, { HOME: root })).toBe(0);
    expect((await readFile(join(root, "claude.log"), "utf8")).trim().split("\n")).toEqual([market, "plugin update ndf@ai-plugins -y --scope user"]);
    const want = source.source === "directory" ? { source: "git", url: "https://github.com/devbasex/ai-plugins.git" } : source;
    expect(JSON.parse(await readFile(settings, "utf8"))).toEqual({ model: "opus", extraKnownMarketplaces: { "ai-plugins": { source: want } } });
    // 管理の設定で範囲が managed に変わっていれば、その範囲を更新する
    await writeFile(join(plugins, "installed_plugins.json"), JSON.stringify({ plugins: { "ndf@ai-plugins": [{ scope: "managed" }] } }));
    expect(await run(["update-ndf"], "", undefined, { HOME: root })).toBe(0);
    expect((await readFile(join(root, "claude.log"), "utf8")).trim().split("\n").at(-1)).toBe("plugin update ndf@ai-plugins -y --scope managed");
  });

  it("stop・run: キューの外で流している実行だけを番号で区切り、この停止で止めたものを残す。続きは同じ番号で流す（#865）", async () => {
    const bin = join(root, "bin");
    await mkdir(bin);
    await mkdir(join(root, "web"));
    await mkdir(join(root, ".nd"));
    // 実物の `ndf run --status` は番号を name（#<番号>）で返し、issue の項目を持たない
    const runs = (result: string) => JSON.stringify({ items: [["#567", result], ["#12", "running"], ["#9", "stopped_by_user"]].map(([name, state]) => ({ kind: "issue", name, result: state, updated_at: "2026-12-16T12:28:00+00:00" })) });
    const queue = JSON.stringify({ items: [{ kind: "issue", name: "#12", repo: join(root, "web"), result: "running" }, { kind: "issue", name: "#567", repo: "/work/other", result: "running" }], metrics: { repos: [{}], state: "paused" } });
    await writeFile(
      join(bin, "ndf"),
      `#!/bin/bash
echo "$*" >> "${root}/ndf.log"
[ "$1 $3" != "run --detach" ] || printf '%s' "$NDF_CONTEXT_LIMIT" > "${root}/run-limit"
case "$*" in
"--version") echo "ndf 12.7.0" ;;
"run --status") if [ -e "${root}/halted" ]; then echo '${runs("stopped_by_user")}'; else echo '${runs("running")}'; fi ;;
"supervisor --status") echo '${queue}' ;;
"run --stop "*) cp "${root}/.nd/runs-stopping" "${root}/seen"; [ "$3" = 567 ] && touch "${root}/halted" ;;
*) echo '{"items":[]}' ;;
esac
`,
      { mode: 0o755 },
    );
    expect(await run(["stop", "acme/web", "5"], "")).toBe(0);
    expect(await run(["run", "acme/web", "567"], "")).toBe(0);
    const log = (await readFile(join(root, "ndf.log"), "utf8")).trim().split("\n");
    expect(log.filter((line) => line.startsWith("run") && line !== "run --status")).toEqual(["run --stop 567", "run 567 --detach"]);
    // 工程の AI の運用上限も、オーガナイザーと同じ（#1900）
    expect(await readFile(join(root, "run-limit"), "utf8")).toBe("450000");
    // 先に人が止めていた #9 は残さない
    expect(await readFile(join(root, ".nd", "runs-interrupted"), "utf8")).toBe(`${JSON.stringify({ name: "#567", updated_at: "2026-12-16T12:28:00+00:00", repo: join(root, "web") })}\n`);
    // 止める前に番号を書いてあり、印を残した後に消す（#886）
    expect(await readFile(join(root, "seen"), "utf8")).toBe(`${JSON.stringify({ name: "#567", repo: join(root, "web") })}\n`);
    await expect(readFile(join(root, ".nd", "runs-stopping"), "utf8")).rejects.toThrow();
  });

  it("stop: 止まりを確かめられなければ止める途中の番号を残し、次の手順で印を残す（#886）", async () => {
    const bin = join(root, "bin");
    await mkdir(bin);
    await mkdir(join(root, "web"));
    await mkdir(join(root, ".nd"));
    const runs = (result: string) => JSON.stringify({ items: [{ kind: "issue", name: "#567", result, updated_at: "2026-12-16T12:28:00+00:00" }] });
    const ndf = (result: string) => writeFile(join(bin, "ndf"), `#!/bin/bash\ncase "$*" in "run --status") echo '${runs(result)}' ;; *) echo '{"items":[]}' ;; esac\n`, { mode: 0o755 });
    await ndf("running");
    expect(await run(["stop", "acme/web", "0"], "")).toBe(0);
    expect(await readFile(join(root, ".nd", "runs-stopping"), "utf8")).toBe(`${JSON.stringify({ name: "#567", repo: join(root, "web") })}\n`);
    await ndf("stopped_by_user");
    expect(await run(["stop", "acme/web", "0"], "")).toBe(0);
    expect(await readFile(join(root, ".nd", "runs-interrupted"), "utf8")).toBe(`${JSON.stringify({ name: "#567", updated_at: "2026-12-16T12:28:00+00:00", repo: join(root, "web") })}\n`);
    await expect(readFile(join(root, ".nd", "runs-stopping"), "utf8")).rejects.toThrow();
  });

  describe("stop・start: 停止の手順で区切った実行を、再開で続ける（#932）", () => {
    const AT = "2026-12-16T12:28:00+00:00";
    type Status = Record<string, [result: string, updatedAt?: string]>;
    const prepare = async () => {
      for (const dir of [join(root, "bin"), join(root, "web"), join(root, ".nd")]) await mkdir(dir, { recursive: true });
      await placeConversation();
      for (const name of ["sh", "node"]) await writeFile(join(root, "bin", name), "#!/bin/bash\nexit 0\n", { mode: 0o755 });
      const ndf = `#!/bin/bash
case "$*" in
"relay ls") echo '{"items":[{"name":"session","running":true}]}' ;;
"run --status") cat "${root}/status.json" ;;
"run --stop "*) [ ! -e "${root}/after-stop.json" ] || cp "${root}/after-stop.json" "${root}/status.json" ;;
"run 8 --detach") echo "$*" >> "${root}/ran"; [ ! -e "${root}/after-fail.json" ] || cp "${root}/after-fail.json" "${root}/status.json"; echo '{"status":"stopped","cause":{"kind":"unavailable","detail":"tmux がない"}}'; exit 1 ;;
"run "*" --detach") echo "$*" >> "${root}/ran" ;;
*) [ -e "${root}/supervisor.json" ] && cat "${root}/supervisor.json" || echo '{"items":[],"metrics":{"state":"paused","repos":[],"runner":null}}' ;;
esac
`;
      await writeFile(join(root, "bin", "ndf"), ndf, { mode: 0o755 });
    };
    const status = (file: string, runs: Status) => writeFile(join(root, file), JSON.stringify({ items: Object.entries(runs).map(([number, [result, updated_at = AT]]) => ({ kind: "issue", name: `#${number}`, result, updated_at })) }));
    const step = async (...args: string[]) => expect(await run(args, "", undefined, { HOME: root, ND_RELAY: root, ND_SECRETS: join(root, "none") })).toBe(0);
    const ran = async () => (await readFile(join(root, "ran"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");

    it("強制で止めると、区切らず（run --stop も pause も打たず）に番号と会話の ID だけを残し、再開で続ける。人が中断していたキューは中断のまま（#1494）", async () => {
      await prepare();
      await writeFile(join(root, "bin", "ndf"), (await readFile(join(root, "bin", "ndf"), "utf8")).replace("case \"$*\" in", `echo "$*" >> "${root}/ndf.log"\ncase "$*" in`), { mode: 0o755 });
      await status("status.json", { 7: ["running"] });
      await step("stop", "acme/web", "1", "force");
      const log = (await readFile(join(root, "ndf.log"), "utf8")).trim().split("\n");
      expect(log.filter((line) => line.startsWith("run --stop") || line.includes("--pause"))).toEqual([]);
      expect(await readFile(join(root, ".nd", "runs-stopping"), "utf8")).toBe(`${JSON.stringify({ name: "#7", repo: join(root, "web") })}\n`);
      // コンテナと一緒に落ちた実行は lost になる
      await status("status.json", { 7: ["lost"] });
      await step("start", SES, "acme/web");
      expect(await ran()).toEqual(["run 7 --detach"]);
      expect((await readFile(join(root, "ndf.log"), "utf8")).split("\n").filter((line) => line.includes("--resume"))).toEqual([]);
    });

    it("止めた後に動いて、人が止め直した実行は続けない", async () => {
      await prepare();
      await status("status.json", { 7: ["running"] });
      await status("after-stop.json", { 7: ["stopped_by_user"] });
      await step("stop", "acme/web", "1");
      await status("status.json", { 7: ["stopped_by_user", "2026-12-16T13:00:00+00:00"] });
      await step("start", SES, "acme/web");
      expect(await ran()).toEqual([]);
    });

    it("始められなければ理由を残し、ほかの実行とセッションは続ける", async () => {
      await prepare();
      await status("status.json", { 7: ["running"], 8: ["running"] });
      await status("after-stop.json", { 7: ["stopped_by_user"], 8: ["stopped_by_user"] });
      await step("stop", "acme/web", "1");
      await status("status.json", { 8: ["stopped_by_user"], 7: ["stopped_by_user"] });
      await step("start", SES, "acme/web");
      expect((await ran()).sort()).toEqual(["run 7 --detach", "run 8 --detach"]);
      const marks = (await readFile(join(root, ".nd", "runs-interrupted"), "utf8")).trim().split("\n").map((line) => JSON.parse(line) as object);
      expect(marks.filter((mark) => "problem" in mark)).toEqual([{ name: "#8", updated_at: AT, repo: join(root, "web"), problem: "tmux がない" }]);
    });

    describe("スロットの空きを待っていた実行（#946）", () => {
      const LATER = "2026-12-16T13:00:00+00:00";

      it("停止のときに待っていた実行を、再開で 1 回だけ待ちに戻す。キューの実行と、停止の前に人が止めた実行は戻さない", async () => {
        await prepare();
        await writeFile(join(root, "supervisor.json"), JSON.stringify({ items: [{ kind: "issue", name: "#4", repo: join(root, "web"), result: "queued" }], metrics: { state: "paused", repos: [join(root, "web")], runner: null } }));
        await status("status.json", { 4: ["queued"], 5: ["stopped_by_user"], 6: ["queued"], 7: ["queued"] });
        await step("stop", "acme/web", "1");
        expect(await ran()).toEqual([]);
        // 待たせていたプロセスが消え、記録の無い 6 は行が消え、前の回の記録がある 7 はその行（待ち始める前の最終更新）に戻る
        await status("status.json", { 5: ["stopped_by_user"], 7: ["stopped", "2026-12-16T12:00:00+00:00"] });
        await step("start", SES, "acme/web");
        expect(await ran()).toEqual(["run 6 --detach", "run 7 --detach"]);
        await step("start", SES, "acme/web");
        expect(await ran()).toEqual(["run 6 --detach", "run 7 --detach"]);
      });

      it("待ち始めた後に人が止めた実行は戻さない", async () => {
        await prepare();
        await status("status.json", { 6: ["queued"] });
        await step("stop", "acme/web", "1");
        await status("status.json", { 6: ["stopped_by_user", LATER] });
        await step("start", SES, "acme/web");
        expect(await ran()).toEqual([]);
      });

      it("戻せなければ、始められなかった後の行の最終更新で理由を残し、セッションは続ける", async () => {
        await prepare();
        await status("status.json", { 8: ["queued"] });
        await step("stop", "acme/web", "1");
        await status("status.json", {});
        await status("after-fail.json", { 8: ["stopped", LATER] });
        await step("start", SES, "acme/web");
        expect(await ran()).toEqual(["run 8 --detach"]);
        expect(await readFile(join(root, ".nd", "runs-interrupted"), "utf8")).toBe(`${JSON.stringify({ name: "#8", updated_at: LATER, repo: join(root, "web"), problem: "tmux がない" })}\n`);
      });
    });
  });

  it("hold: 渡した秒だけ待って終わる", async () => {
    expect(await run(["hold", "0"], "exit 0")).toBe(0);
  });
});
