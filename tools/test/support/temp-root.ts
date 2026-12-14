import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// テストの 1 回の実行ごとに、一時ファイルの置き場を 1 つにまとめる。vitest（既定と結合）と Playwright の globalSetup が読む。
// SIGKILL で止まった実行は自分で後始末できないので、次の実行が始めるときに、持ち主の動いていない置き場を消す

// 置き場の名前は nd-test-<PID>-<起動の時刻>-XXXXXX。持ち主を名前に入れるので、作った瞬間からほかの実行が見分けられる
const ROOT_NAME = /^nd-test-(\d+)-([0-9a-z]+)-[0-9A-Za-z]{6}$/;

const MEMORY_DIR = "/dev/shm";

/** 動いているプロセスの起動の時刻。PID の使い回しを見分けるためだけの値で、単位は OS で違う。動いていなければ undefined */
export function processStart(pid: number): string | undefined {
  let state: string | undefined;
  let start: number;
  if (existsSync("/proc/self/stat")) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      return undefined;
    }
    // 2 番目の欄（実行ファイルの名前）は空白と括弧を含み得るので、最後の括弧の後から数える。状態は 3 番目、起動の時刻は 22 番目
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    state = fields[0];
    start = Number(fields[19]);
  } else {
    const env = { ...process.env, LC_ALL: "C", TZ: "UTC" };
    const { stdout } = spawnSync("ps", ["-o", "stat=,lstart=", "-p", String(pid)], { env, encoding: "utf8" });
    const [, stat, lstart] = /^\s*(\S+)\s+(.+?)\s*$/.exec(stdout ?? "") ?? [];
    state = stat;
    start = Date.parse(`${lstart} UTC`);
  }
  // 親が終了を受け取っていないだけのプロセス（ゾンビ）は、もう動いていない
  if (state === undefined || /^[ZX]/.test(state) || Number.isNaN(start)) return undefined;
  return start.toString(36);
}

function removeStaleRoots(base: string): void {
  for (const name of readdirSync(base)) {
    const [, pid, start] = ROOT_NAME.exec(name) ?? [];
    if (pid === undefined || processStart(Number(pid)) === start) continue;
    try {
      rmSync(join(base, name), { recursive: true, force: true });
    } catch (error) {
      // ほかの OS ユーザーの物や、同時に始めたほかの実行が消している物。テストは止めない
      console.warn(`残った一時ファイルの置き場を消せない: ${join(base, name)}（${String(error)}）`);
    }
  }
}

/** 持ち主の動いていない置き場を base から消し、この実行の置き場を作ってパスを返す */
export function createTempRoot(base: string): string {
  removeStaleRoots(base);
  return realpathSync(mkdtempSync(join(base, `nd-test-${process.pid}-${processStart(process.pid)}-`)));
}

function writable(dir: string): boolean {
  try {
    accessSync(dir, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * globalSetup。TMPDIR をこの実行の置き場へ向け、終わりに戻して消す関数を返す。ワーカーはこの後に起き、環境変数を受け継ぐ。
 * メモリの上の置き場が使える OS では、そこにも 1 つ作って ND_TEST_MEMORY_DIR で渡す
 */
export default function setup(): () => void {
  const before = process.env.TMPDIR;
  const roots = [createTempRoot(tmpdir())];
  process.env.TMPDIR = roots[0];
  if (writable(MEMORY_DIR)) {
    const memory = createTempRoot(MEMORY_DIR);
    roots.push(memory);
    process.env.ND_TEST_MEMORY_DIR = memory;
  }
  return () => {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
    delete process.env.ND_TEST_MEMORY_DIR;
    for (const root of roots) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  };
}
