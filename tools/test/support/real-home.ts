import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// テストが、本物のホームにある nd ランタイムの配布物と Claude Code の設定に触れたら、実行を失敗にする（#2104）。
// セッションのコンテナの中でテストを流すと、偽の docker などを通して、動いているセッションの本物へ書き得る。
// vitest（既定と結合）と Playwright の globalSetup が読む

const STATE_DIR = ".local/state/nd-runtime";
const SETTINGS = ".claude/settings.json";

function digestOf(path: string): string | undefined {
  try {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

/** 見張るファイルのパスと SHA-256。無いファイルは入れない */
function snapshot(home: string, resident: boolean): Map<string, string> {
  const dir = join(home, STATE_DIR);
  const watched = [...(resident ? [join(dir, "nd-runtime.mjs")] : filesIn(dir)), join(home, SETTINGS)];
  return new Map(
    watched.flatMap((path) => {
      const digest = digestOf(path);
      return digest === undefined ? [] : [[path, digest] as const];
    }),
  );
}

/** 今の `home` を控え、後で呼ぶと、変わったファイル（足したものと消したものを含む）があれば投げる関数を返す */
export function watchHome(home: string): () => void {
  // 登録した PC では、常駐の nd ランタイムが状態をここへ書き続ける（目印は state.json）。テストの跡と見分けられないので、配布物と設定だけを見る
  const resident = existsSync(join(home, STATE_DIR, "state.json"));
  const before = snapshot(home, resident);
  return () => {
    const after = snapshot(home, resident);
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path)).sort();
    if (changed.length === 0) return;
    throw new Error(`テストの間に、本物のホームのファイルが変わりました: ${changed.join("・")}。テストは一時の HOME と置き場に書いてください。テストの間に nd ランタイムの更新か設定の変更をしたなら、もう一度流してください`);
  };
}

/** globalSetup。終わりに呼ばれる関数が投げると、vitest も Playwright も失敗で終わる */
export default function setup(): () => void {
  return watchHome(homedir());
}
