import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { APPROVAL_EVIDENCE_MODE } from "@nd-factory/contracts/approval-evidence";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAnswerRunner } from "../src/approval-answers.ts";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { readSessionApprovals, type SessionPlace } from "../src/session-approvals.ts";
import { createSessionJobs } from "../src/session-jobs.ts";
import { noOperate } from "./fixtures/runtime-container.ts";

// ミッションのセッションの作業場所で、本物の `ndf run` を実装からマージまで流し、承認をフロントで待つこと（#2422。docs/nd-factory/mission-freedom.md の
// 「作りの Issue の分け方」の順 7）。取得は本物の session.sh の clone、承認の読み取りと答えの受け渡しは本物の nd ランタイムで行う。偽物にするのは、
// NDF の外の口（GitHub と AI・claude のログイン）と、root で書く証拠の置き場の場所と、コンテナの中の /work の場所だけである。
// 打つには ndf・uv・tmux が要る。ndf の場所は ND_NDF_ROOT か、Claude Code のプラグインの一覧から読む

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/ndf-home";
const ISSUE = 7;
const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";

// NDF の Python が始まるときに読む。`ndf run` だけで、外の口を差し替える。AI は 1 行足してコミットの元を作り、マージは手元の origin へ push する
const FAKE_OUTSIDE = `
import os, sys
if "start.py" in " ".join(sys.orig_argv) and "run" in sys.orig_argv:
    import pathlib, subprocess
    sys.path.insert(0, os.environ["ND_TEST_NDF_ROOT"] + "/src")
    from ndf.adapters import git
    from ndf.domains.ask import approval_proof
    from ndf.domains.run import advance, codemetrics
    from ndf.domains.run.outside import Answer, Mode, Outside, Review, Spend
    log = pathlib.Path(os.environ["ND_TEST_LOG"])
    approval_proof.PLACE = pathlib.Path(os.environ["ND_TEST_APPROVALS"])
    codemetrics.which = lambda name: None
    git.Git.remote_repo = lambda self: "${REPO}"
    def note(line):
        with log.open("a") as f:
            f.write(line + "\\n")
    ANSWERS = {
        "split": {"files": ["a.txt"], "mechanical": False, "scope": None, "scope_files": [], "rest": [], "why": None, "keep": None},
        "need_approval": {"kind": "other", "reason": "見本"},
        "design_first": {"screen_mock": False, "design_document": False, "row": "小さな直し", "reason": "見本"},
        "requirement_change": {"changed": "same_meaning", "reason": "見本"},
        "review_criteria": {"edits": [], "questions": []},
        "human_rows": {"rows": []},
        "need_review": {"pick": "skip", "reason": "見本"},
        "review_docs": {"findings": [], "back": None, "back_reason": None},
    }
    class Fake(Outside):
        def ask(self, prompt, worktree, step, env=None):
            docs = step["prompt"] == "docs.md"
            if not docs:
                note("implement")
                (worktree / "a.txt").write_text("直した\\n")
            tidied = {"chapters": [], "no_chapters": "見本", "screen_changed": False, "mocks": []}
            return Answer("要約", "題", Spend(0.5), (), design_docs=tidied if docs else None)
        def pick_mode(self, prompt, cwd, step, schema):
            return Mode("light", ["a.txt"], "見本", Spend(0.1))
        def decide(self, prompt, cwd, step, schema):
            name = pathlib.Path(schema).name.split(".")[0]
            return ANSWERS.get(name, {"toward": "stay", "reason": "見本"}), Spend(), None
        def review(self, prompt, cwd, step, schema):
            return Review([], Spend(0.1))
        def command(self, command, worktree, seconds, env=None):
            note("check")
        def issue(self, number):
            return {"title": "文言を直す", "body": "案内の文言だけを変える"}
        def create_pr(self, branch, base, title, body, assignees):
            note("pr " + base)
            return 70
        def merge(self, pr, head, checks, seconds, interval, method=None):
            subprocess.run(["git", "push", "-q", "origin", head + ":refs/heads/main"], cwd=self._main_dir, check=True)
            note("merge " + head)
        def close_issue(self, number, note_text=""):
            note("close")
    QUIET = {
        "mark_running": None, "take_charge": None, "issue_closed": False, "is_operation": False, "merged_pull": None, "pull_base": None, "ended_pull": None,
        "ci_checks": [], "can_merge": False, "fallen_log": None, "append_to_issue": None, "wait_on": None, "start_settled": False, "drop_compose": [],
        "pull_open": True, "update_pr": None, "approval_required": None, "note_in_issue": None, "set_draft": None, "is_draft": False, "drafted_by_run": False,
        "mark_drafted": None, "check_criteria": None, "add_progress": None, "pull_merged": False, "required_checks": [], "reviewed": True,
    }
    for name, value in QUIET.items():
        setattr(Fake, name, lambda self, *args, _value=value, **more: _value)
    def outside(main, name, tools, account=None):
        made = Fake(main, name, tools, account)
        made._main_dir = main
        return made
    advance.Outside = outside
`;

let root: string;
let ndfRoot: string;
let clone: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-mission-run-")));
  ndfRoot = env["ND_NDF_ROOT"] ?? (JSON.parse(await readFile(join(homedir(), ".claude/plugins/installed_plugins.json"), "utf8")) as { plugins: Record<string, { installPath: string }[]> }).plugins["ndf@ai-plugins"]![0]!.installPath;
  for (const dir of ["bin", "home", "py", "tmp", "state", "approvals", "work/.nd/home", "seed/.ndf"]) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "py", "sitecustomize.py"), FAKE_OUTSIDE);
  // 承認の証拠を求める印。本物では nd ランタイムが root で置く
  await writeFile(join(root, "approvals", APPROVAL_EVIDENCE_MODE.file), APPROVAL_EVIDENCE_MODE.text);
  await writeFile(join(root, "bin", "gh"), "#!/bin/sh\nprintf 'acme-dev\\tops@example.com\\n'\n", { mode: 0o755 });
  // 答えを渡した後の実行は、始める前に claude のログインを確かめる
  await writeFile(join(root, "bin", "claude"), `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify({ loggedIn: true, configDirectory: join(root, "home/.claude") })}'\n`, { mode: 0o755 });
  // 運用中のフェーズでは、マージの前に人の承認を待つ
  await writeFile(join(root, "seed/.ndf/project.json"), JSON.stringify({ phase: "production", test: { suites: [{ name: "lint", kind: "lint", command: "true" }] } }));
  await writeFile(join(root, "seed/a.txt"), "元\n");
  for (const args of [["init", "-q", "-b", "main", "seed"], ["-C", "seed", "add", "-A"], ["-C", "seed", "commit", "-qm", "始め"], ["clone", "-q", "--bare", "seed", "origin.git"]]) expect(await exec("git", args)).toMatchObject({ code: 0 });
  expect(await exec("bash", [SCRIPT, "clone", REPO, "", `mission/${SES}`])).toMatchObject({ code: 0 });
  clone = join(root, "work/ndf-home");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** コンテナの中の環境。この PC の NDF の記録と設定を読まない */
const inside = (): NodeJS.ProcessEnv => ({
  PATH: `${join(root, "bin")}:${ndfRoot}/bin:${env["PATH"] ?? ""}`,
  HOME: join(root, "home"),
  XDG_CACHE_HOME: env["XDG_CACHE_HOME"] ?? join(homedir(), ".cache"),
  LANG: "C.UTF-8",
  TMPDIR: join(root, "tmp"),
  PYTHONPATH: join(root, "py"),
  NDF_STATE_HOME: join(root, "state"),
  NDF_ASK_SCREEN: "1",
  ND_WORK: join(root, "work"),
  ND_PROJECT: join(root, "none"),
  ND_RELAY_CONTAINER_NAME: "ndf-home",
  ND_TEST_NDF_ROOT: ndfRoot,
  ND_TEST_LOG: join(root, "outside.log"),
  ND_TEST_APPROVALS: join(root, "approvals"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: `url.${root}/origin.git.insteadOf`,
  GIT_CONFIG_VALUE_0: `https://github.com/${REPO}.git`,
  ...Object.fromEntries(["AUTHOR", "COMMITTER"].flatMap((who) => [[`GIT_${who}_NAME`, "acme-dev"], [`GIT_${who}_EMAIL`, "ops@example.com"]])),
});
const exec = async (file: string, args: readonly string[], cwd: string = root): Promise<CommandResult> =>
  await new Promise((resolve) => execFile(file, args, { cwd, env: inside(), timeout: 240_000 }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code ?? 1), stdout, stderr })));

/** コンテナの中で打つ口。/work を手元の作業場所に置き換える */
const place: SessionPlace = {
  container_id: SES as SessionPlace["container_id"],
  run: (command): CommandRunner => async (args, opts) => {
    const real = (text: string): string => text.replaceAll(/(^|[\s"'=])\/work(?=\/|$)/g, `$1${root}/work`);
    const ran = await exec(command, args.map(real), real(opts?.cwd ?? "/work"));
    // git は insteadOf を当てた後の URL を返すので、GitHub の URL に戻す
    return { ...ran, stdout: ran.stdout.replaceAll(`${root}/work`, "/work").replaceAll(`${root}/origin.git`, `https://github.com/${REPO}.git`) };
  },
};
const outsideLog = async (): Promise<string[]> => (await readFile(join(root, "outside.log"), "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
const statusOf = async (): Promise<string> => (JSON.parse((await exec("ndf", ["run", "--status", String(ISSUE)], clone)).stdout) as { items: { result: string }[] }).items[0]?.result ?? "";

describe("ミッションのセッションの ndf run（本物の NDF）", () => {
  it("実装から進み、承認をフロントで待つ。AI が打った承認は受けず、本人がフロントで答えるとマージまで流れる", async () => {
    // セッションのブランチの clone のまま流す
    expect((await exec("git", ["symbolic-ref", "--short", "HEAD"], clone)).stdout.trim()).toBe(`mission/${SES}`);
    const first = await exec("ndf", ["run", String(ISSUE)], clone);
    expect(await statusOf(), `${first.stdout}\n${first.stderr}`).toBe("waiting");
    expect(await outsideLog()).toContain("implement");

    // フロントへ送る承認の行が 1 つ出る
    const [waiting] = await readSessionApprovals([place]);
    expect(waiting?.approvals).toEqual([expect.objectContaining({ issue: ISSUE, pr: 70, source: "run" })]);
    const approval = waiting!.approvals[0]!;

    // 証拠の無い承認は、AI が打っても通らない
    await exec("ndf", ["run", String(ISSUE), "--approve"], clone);
    expect(await statusOf()).toBe("waiting");
    expect((await outsideLog()).filter((line) => line.startsWith("merge"))).toEqual([]);

    // 本人の答えを、nd ランタイムが証拠を置いてから渡す
    const problems: string[] = [];
    const runner = createAnswerRunner({
      dir: root,
      nowMs: () => Date.now(),
      isRunning: async () => true,
      jobs: createSessionJobs({ runnerOf: (_id, command) => place.run(command), operate: noOperate }),
      takesEvidence: async () => true,
      placeEvidence: async (_id, evidence) => {
        await writeFile(join(root, "approvals", `${evidence.request_id}.json`), JSON.stringify(evidence));
        return true;
      },
      onDone: () => undefined,
      onProblem: (reason) => problems.push(reason),
    });
    runner.accept([{ kind: "approval", answer_id: "apa_01890a5d-ac96-774b-bcce-0000000000b1", container_id: SES, repository: REPO, issue: ISSUE, digest: approval.digest, word: "approved", reason: null, answered_at: new Date().toISOString() } as never]);
    await vi.waitFor(async () => expect(await statusOf()).toBe("done"), { timeout: 240_000, interval: 2_000 });
    expect(problems).toEqual([]);

    // 承認した変更が、既定のブランチに入った
    expect((await exec("git", ["-C", "origin.git", "show", "main:a.txt"])).stdout).toBe("直した\n");
    expect((await outsideLog()).filter((line) => line === "close")).toHaveLength(1);
    expect(await readSessionApprovals([place])).toEqual([expect.objectContaining({ approvals: [] })]);
  }, 600_000);
});
