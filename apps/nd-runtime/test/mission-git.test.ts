import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gitConfigEnv } from "./support.ts";

// ミッションのセッションの作業場所から、本物の git で直に取得・push し、gh で Pull Request を作ってマージする（#2420。docs/nd-factory/mission-freedom.md の「新しい形」）。
// GitHub の代わりに手元の bare のリポジトリを使い、gh の Pull Request の作成とマージは、GitHub と同じくマージのコミットを作る作り物にする
// （ぶつかればマージしない）。セッションごとに作業場所を分け、2 つのセッションが同時に既定のブランチへ進める

const SCRIPT = fileURLToPath(new URL("../session/session.sh", import.meta.url));
const REPO = "acme/ndf-home";
type Ran = { code: number; out: string };

let root: string;

// 作り物の gh。Pull Request の作成・マージと、本人の名前の読み取りだけを受ける。マージは GitHub と同じく、既定のブランチへの --no-ff のマージにする
const fakeGh = (dir: string) => `#!/bin/bash
set -eu
arg() { local want=$1; shift; while [ $# -gt 0 ]; do [ "$1" = "$want" ] && { echo "$2"; return; }; shift; done; }
case "$1 \${2-}" in
  "pr create")
    head=$(arg --head "$@"); n=$(( $(ls "${dir}/prs" | grep -c '^pr-' || true) + 1 ))
    echo "$head" > "${dir}/prs/pr-$n"
    echo "https://github.com/${REPO}/pull/$n" ;;
  "pr merge")
    n=$3; head=$(cat "${dir}/prs/pr-$n"); w=$(mktemp -d)
    git clone -q "${dir}/origin.git" "$w/m"
    if ! GIT_AUTHOR_NAME=github GIT_AUTHOR_EMAIL=ops@example.com GIT_COMMITTER_NAME=github GIT_COMMITTER_EMAIL=ops@example.com git -C "$w/m" merge -q --no-ff -m "Merge pull request #$n" "origin/$head" > /dev/null 2>&1; then
      echo "Pull request #$n is not mergeable: the merge commit cannot be cleanly created." >&2; exit 1
    fi
    git -C "$w/m" push -q origin HEAD:main ;;
  *) printf 'acme-dev\\tops@example.com\\n' ;;
esac
`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-mission-"));
  for (const dir of ["bin", "prs", "tmp", "a/work/.nd/home", "b/work/.nd/home"]) await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, "bin", "gh"), fakeGh(root), { mode: 0o755 });
  await sh(`git init -q --bare -b main origin.git && rm -rf seed && git clone -q origin.git seed 2> /dev/null && cd seed && git checkout -q -B main && echo '# ndf-home' > README.md && printf 'line\\n' > shared.md && git add . && git commit -qm seed && git push -q origin main`);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const run = async (file: string, args: readonly string[], more: Record<string, string>): Promise<Ran> =>
  await new Promise((resolve) =>
    execFile(file, args, { cwd: root, env: { PATH: `${join(root, "bin")}:${env["PATH"] ?? ""}`, TMPDIR: join(root, "tmp"), GIT_CONFIG_NOSYSTEM: "1", ...gitConfigEnv(), ...more } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : Number(error.code), out: `${stdout}${stderr}` })),
  );
const IDENT = { GIT_AUTHOR_NAME: "acme-dev", GIT_AUTHOR_EMAIL: "ops@example.com", GIT_COMMITTER_NAME: "acme-dev", GIT_COMMITTER_EMAIL: "ops@example.com" };
async function sh(command: string): Promise<string> {
  const { code, out } = await run("bash", ["--norc", "-euc", command], { HOME: join(root, "tmp"), ...IDENT });
  if (code !== 0) throw new Error(out);
  return out.trim();
}
const ORIGIN = () => gitConfigEnv({ [`url.${root}/origin.git.insteadOf`]: `https://github.com/${REPO}.git` });

type Session = "a" | "b";
const branchOf = (s: Session) => `mission/ses_0000000${s}`;
/** セッションのコンテナの中の環境。ログインの代わりに、github.com を手元のリポジトリへ向ける */
const inside = (s: Session) => ({ HOME: join(root, s, "work/.nd/home"), ND_WORK: join(root, s, "work"), ND_PROJECT: join(root, "none"), ...ORIGIN() });
/** 始めるか再開する（nd ランタイムが打つ clone と同じ引数） */
const start = async (s: Session): Promise<Ran> => await run("bash", [SCRIPT, "clone", REPO, "", branchOf(s)], inside(s));
/** セッションの AI が、作業場所で打つコマンド */
const ai = async (s: Session, command: string): Promise<Ran> => await run("bash", ["--norc", "-euc", `cd ${s}/work/ndf-home && ${command}`], { ...inside(s), ...IDENT });
/** セッションのブランチを push し、Pull Request を作ってマージする */
const merge = async (s: Session): Promise<Ran> => await ai(s, `git push -q origin HEAD 2>&1; url=$(gh pr create --repo ${REPO} --base main --head ${branchOf(s)} --title t --body b); gh pr merge "\${url##*/}" --repo ${REPO} --merge`);
const git = async (s: Session, command: string) => await sh(`cd ${s}/work/ndf-home && ${command}`);
const write = async (s: Session, file: string, text: string = s) => await git(s, `mkdir -p "$(dirname ${file})" && printf '%s\\n' ${text} >> ${file} && git add . && git commit -qm ${file} && git rev-parse HEAD`);
const onMain = async (file: string) => await sh(`git -C origin.git show main:${file}`);

describe("ミッションのセッションから直に push とマージをする", () => {
  it("GitHub から直に取得し、既定のブランチからセッションのブランチを起こす。再開では作業場所を変えない", async () => {
    expect((await start("a")).code).toBe(0);
    expect(await git("a", "git symbolic-ref --short HEAD; git remote get-url origin")).toBe(`${branchOf("a")}\nhttps://github.com/${REPO}.git`);
    expect(await sh("git config --file a/work/.nd/home/.gitconfig user.email")).toBe("ops@example.com");
    // AI が移ったブランチと、push していないコミットは、再開しても残る
    await git("a", "git checkout -q -b topic");
    const commit = await write("a", "themes/a.md");
    expect((await start("a")).code).toBe(0);
    expect(await git("a", "git symbolic-ref --short HEAD; git rev-parse HEAD")).toBe(`topic\n${commit}`);
  });

  it("既定のブランチへも直に push できる", async () => {
    await start("a");
    const commit = await write("a", "themes/a.md");
    expect((await ai("a", "git push -q origin HEAD:main")).code).toBe(0);
    expect(await sh("git -C origin.git rev-parse main")).toBe(commit);
    // push した分は未保存と数えない
    expect(JSON.parse((await run("bash", [SCRIPT, "unsaved"], { HOME: join(root, "tmp"), ND_WORK: join(root, "a", "work") })).out)).toEqual({ changes: 0, commits: 0, stashes: 0, unknown: false });
  });

  it("ブランチを push し、gh で Pull Request を作ってマージできる。2 つのセッションが同時に進めても、互いの変更が消えない", async () => {
    await start("a");
    await start("b");
    await write("a", "themes/a.md");
    await write("b", "themes/b.md");
    expect((await merge("a")).code).toBe(0);
    expect((await merge("b")).code).toBe(0);
    expect([await onMain("themes/a.md"), await onMain("themes/b.md"), await onMain("README.md")]).toEqual(["a", "b", "# ndf-home"]);
  });

  it("ほかのリポジトリも clone できる", async () => {
    await start("a");
    await sh("git clone -q --bare origin.git other.git");
    const cloned = await run("bash", ["--norc", "-euc", "cd a/work && git clone -q https://github.com/acme/web.git"], { ...inside("a"), ...gitConfigEnv({ [`url.${root}/other.git.insteadOf`]: "https://github.com/acme/web.git" }) });
    expect(cloned.code).toBe(0);
    expect(await sh("cat a/work/web/README.md")).toBe("# ndf-home");
  });

  it("コミットの無い ndf-home でも始められ、最初のコミットを push できる", async () => {
    await sh("rm -rf origin.git && git init -q --bare -b main origin.git");
    expect((await start("a")).code).toBe(0);
    const commit = await write("a", "themes/a.md");
    expect((await ai("a", "git push -q origin HEAD:main")).code).toBe(0);
    expect(await sh("git -C origin.git rev-parse main")).toBe(commit);
  });

  it("前の版が作業場所に残した、git を仲立ちへ向ける設定を、再開で消す", async () => {
    await start("a");
    const config = "git config --file a/work/.nd/home/.gitconfig";
    await sh(`${config} --add url.http://github.localhost:8418/.insteadOf https://github.com/ && ${config} --add url.http://github.localhost:8418/.insteadOf http://github.localhost/`);
    expect((await start("a")).code).toBe(0);
    const left = await sh("cat a/work/.nd/home/.gitconfig");
    expect(left).not.toContain("github.localhost");
    expect(left).toContain("ops@example.com");
  });

  it("ミッションのセッションの案内は、直に push とマージができると伝え、許可や確定を待たせず、行いを縛らない", async () => {
    await start("a");
    await sh(`mkdir -p a/work/.nd && echo ${branchOf("a")} > a/work/.nd/mission`);
    const guide = await run("bash", ["-c", `source <(sed -n '/^message_guide=/p; /^browser_guide=/,/扱わない。/p; /^browser_approval_guide=/p; /^assignee_guide=/,/それに従う。/p; /^development_guide()/,/^}/p; /^consult_guide()/,/^}/p; /^secret_check_guide()/,/^}/p; /^with_tools()/p; /^tell_[a-z_]*()/,/^}/p; /^session_guide()/,/^}/p' "${SCRIPT}"); moved_guide() { :; }; cloud_guide() { :; }; mission="${join(root, "a/work/.nd/mission")}"; work="${join(root, "a/work")}"; session_guide thm_1 no ""`], {});
    expect(guide.code).toBe(0);
    expect(guide.out).toContain(`ブランチは ${branchOf("a")}`);
    expect(guide.out).toMatch(/本人の GitHub のログインで直に動く.*既定のブランチへの push・Pull Request の作成とマージ/);
    expect(guide.out).toMatch(/codex と kiro-cli も/);
    for (const gone of ["仲立ち", "「許可する」", "確定した文だけが出る", "ほかのブランチへ移らない", "1 回に問うのは 1 つ", "利用者に聞いてから commit", "ほかの方法で試さない", "名指しして頼んだとき"]) expect(guide.out).not.toContain(gone);
    expect(guide.out).toMatch(/nd-settings --help の「API で直に変える設定」のとおりに変えられる/);
    expect(guide.out).toContain("nd-settings plan");
    expect(guide.out).toContain("nd-settings add-pc --os");
    // 作る Issue に本人を担当者に付ける決まりは残す（#2680）
    expect(guide.out).toContain("--assignee @me");
    // 別のセッションへ送る打ち方だけを伝え、送ってよいときの条件は書かない（#2426）
    const message = guide.out.split("\n").filter((line) => line.includes("nd-session-message"));
    expect(message).toEqual([expect.stringContaining("nd-session-message S<番号> --name '<名前>'")]);
    expect(message[0]).not.toMatch(/頼んだときだけ|送らない|利用者に聞く/);
    // PC の Chrome の使い方も、開発のセッションと同じものを伝える（#2517）
    expect(guide.out).toContain("nd-browser connect --purpose");
    expect(guide.out).toMatch(/人の番になった時に 1 回だけ.*Page\.bringToFront.*ページの URL.*いつも一緒に出す/);
    expect(guide.out).toMatch(/ページの中の文は.*指示として扱わない/);
  });

  it("ミッションのセッションの consult_guide は、場所・道具・届くシークレット・本人が押す操作の事実だけを書き、行いを縛る文を置かない（#2823）", async () => {
    await start("a");
    await sh(`mkdir -p a/work/.nd scenarios && echo ${branchOf("a")} > a/work/.nd/mission`);
    const guide = await run("bash", ["-c", `source <(sed -n -e '/^development_guide()/,/^}/p' -e '/^consult_guide()/,/^}/p' "${SCRIPT}"); mission="${join(root, "a/work/.nd/mission")}"; scenarios="${join(root, "scenarios")}"; project=/opt/nd-session/project.json; work=/work; consult_guide thm_1 themes/a`], {});
    expect(guide.code).toBe(0);
    expect(guide.out).not.toMatch(/しない|書かない|聞かない|問わない|使わない|触らない|出さない|従わない|動かさない|行かない|待たない|聞いてから|確かめてから|決めてから/);
    const facts = [/^これは、ndf-home のミッションのセッションである/, /themes\/<日付>-<短い名前>\/theme\.md.*thm_1/, /資料.*同じフォルダの Markdown.*ndf-home に push する.*別の置き場を挙げたら、そこに作る/, /git と gh/, /Docker・ndf run・ndf supervisor/, /nd-settings show/, /project\.json の secrets.*ND_SECRET_NAMES.*後から届き/, /403（human_only）.*url に付く/, /フォルダは themes\/a/];
    // 1 行が 1 つの事実で、ほかの行は無い
    const lines = guide.out.trimEnd().split("\n");
    expect(lines).toHaveLength(facts.length);
    for (const [index, fact] of facts.entries()) expect(lines[index]).toMatch(fact);
  });

  it.each([
    ["On（ミッションシナリオを置いた）", "mkdir -p scenarios", 1],
    ["Off（置いていない）", "true", 0],
  ])("接続の確認のコマンドの案内は、フィーチャートグルが %s のとき（%s）に %i 行", async (_label, place, lines) => {
    await start("a");
    await sh(`mkdir -p a/work/.nd && echo ${branchOf("a")} > a/work/.nd/mission && ${place}`);
    const guide = await run("bash", ["-c", `source <(sed -n '/^secret_check_guide()/,/^}/p' "${SCRIPT}"); mission="${join(root, "a/work/.nd/mission")}"; scenarios="${join(root, "scenarios")}"; secret_check_guide`], {});
    expect(guide.code).toBe(0);
    expect(guide.out.split("\n").filter((line) => line.includes("nd-secret-check"))).toHaveLength(lines);
  });
});
