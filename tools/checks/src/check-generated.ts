import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// 生成のスクリプトを、1 つの Node.js の中で順に `check` で動かし、初めに落ちた所で止まる（#4263）。
// スクリプトごとに起こすと、Node.js の起動と、同じ形の正本の読み込みを、その数だけ繰り返す。
// 使い方: node tools/checks/src/check-generated.ts <スクリプト>...

const scripts = process.argv.slice(2);
if (scripts.length === 0) throw new Error("生成のスクリプトを 1 つ以上渡す");
for (const script of scripts) {
  const path = resolve(script);
  // 生成のスクリプトは、自分が直に起こされたときだけ動く（argv[1] が自分のパス）
  process.argv = [process.execPath, path, "check"];
  // 前のスクリプトが import したものは読み込み済みで、そのままでは何もせずに通る。後ろに印を付けて、必ず新しく読み込む
  await import(`${pathToFileURL(path).href}?check`);
  if (process.exitCode) break;
}
