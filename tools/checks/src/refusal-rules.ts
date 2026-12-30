/**
 * 通す・止めるの決まりに反する作りが、新しく入っていないかの検査（#3568。決まりは docs/nd-factory/refusal-rules.md の「決まり」）。
 *
 *     node tools/checks/src/refusal-rules.ts
 *
 * 今ある所をファイルごとの数で覚え（`tools/checks/refusal-rules.json` の `known`）、数が違えば落とす。増えたときも、減ったのに覚えた数を減らしていないときも落ちる。
 * 正しい使い方は、`allowed` に理由を書いて足す。語で見つけるので、書き方を変えると漏れる。
 *
 * 終了コード: 0 覚えた数のとおり、1 数が違う・一覧か git が読めない
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { runGit } from "./e2e-scope.ts";

const LEDGER_FILE = "tools/checks/refusal-rules.json";
const RULES_DOC = "docs/nd-factory/refusal-rules.md#決まり";

/** 見る置き場。nd ランタイムと、nd ランタイムが使う API と、両方が使う横断の部品 */
const SCOPE = [
  "apps/nd-runtime/src",
  "apps/nd-runtime/session/parts",
  "apps/nd-runtime/session/project.Dockerfile",
  "apps/api/src/modules/machines",
  "apps/api/src/modules/local",
  "apps/api/src/modules/decisions",
  "apps/api/src/entries/machine-socket-fn.ts",
  "packages/core/src",
];

export type SourceFile = { readonly path: string; readonly text: string };

/** 行の全体がコメントの行を、行の数を変えずに空にする */
const withoutComments = (text: string): string => text.replace(/^[ \t]*(?:\/\/|\/?\*|#).*$/gm, "");

const linesOf = (text: string, pattern: RegExp): number[] => [...text.matchAll(pattern)].map(({ index }) => text.slice(0, index).split("\n").length);

/** 文を切る上限の定数。一覧の件数を減らしていないので見ない */
const TEXT_LIMIT = /(?:^|_)(?:TEXT|CHARS|LENGTH|BYTES|NAME|TITLE|REASON|PURPOSE|DESCRIPTION|PATH)(?:_|$)|Chars$/;
/** 切った所のそばに、残りの数か「全部ではない」の印がある */
const TELLS_REST = /remaining|omitted|partial|truncated|\bcomplete:/i;

type Rule = {
  /** 決まりに反する作り */
  readonly title: string;
  /** 直し方 */
  readonly fix: string;
  /** 当たった行の番号 */
  readonly find: (text: string) => number[];
};

export const RULES = {
  unread: {
    title: "読み取りの失敗を、[] か false にして返す（決まり 2）",
    fix: "「無い」と「読めない」を分けて返す（packages/core/src/reading.ts の readingOf）。無いと確かめたとき（ENOENT など）だけ [] か false にし、ほかの失敗は投げるか unreadable で返す",
    find: (text) => {
      const code = withoutComments(text);
      return [
        // .catch(() => [])
        /\bcatch\(\s*(?:async\s+)?(?:\([^()]*\)|\w+)\s*=>\s*\(?(?:\[\]|false\b)/g,
        // (….catch(() => null)) ?? []
        /\bcatch\(\(\)\s*=>\s*(?:null|undefined)\)\)*\s*\?\?\s*(?:\[\]|false\b)/g,
        // catch { …; return []; }。`if (無いと確かめた) return []` は当てない
        /\bcatch\s*\(?\s*(?:\([^()]*\)|\w+)?\s*\)?\s*(?:=>\s*)?\{(?:(?:[^{}]|\{[^{}]*\})*[;}\n])?\s*return\s+(?:\[\]|false)(?=\s*(?:;|\}|as\b|$))/gm,
      ].flatMap((pattern) => linesOf(code, pattern));
    },
  },
  redact: {
    title: "項目の名前から伏せる関数を、記録を書くファイルのほかで使う（決まり 1）",
    fix: "名前から伏せる redact と isSecretKey を使わない。伏せるのは、登録したシークレットの値と、決めた形のシークレット（packages/contracts/src/secret-shapes.ts）だけにする",
    find: (text) => linesOf(withoutComments(text), /(?<!function )\b(?:redact|isSecretKey)\(/g),
  },
  cut: {
    title: "一覧を上限の定数で切って、残りの数を返さない（決まり 4）",
    fix: "切った所のそばで、残りの数（remaining）か「全部ではない」の印（complete・partial）を作って返す。長い文を切るだけなら、定数の名前に TEXT か CHARS を入れる",
    find: (text) => {
      const code = withoutComments(text);
      const lines = code.split("\n");
      const cuts = [...code.matchAll(/\.slice\(\s*0,\s*((?:\w+\.)*)([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+|(?<=[A-Z_]\.)max\w+)/g)];
      return cuts
        .filter(([, , limit = ""]) => !TEXT_LIMIT.test(limit))
        .map(({ index }) => code.slice(0, index).split("\n").length)
        .filter((line) => !TELLS_REST.test(lines.slice(Math.max(0, line - 3), line + 3).join("\n")));
    },
  },
  premise: {
    title: "「PC に 1 つ」のような前提を、コードの中の文に置く（決まり 5）",
    fix: "前提を文に書かず、組み合わせの表（docs/nd-factory/refusal-rules.md の「1 台の PC で起きる組み合わせ」と packages/core/test/fixtures/pc-combinations.ts）に行を足してテストで縛る",
    find: (text) => linesOf(text, /(?:PC|マシン|コンテナ|セッション|プロジェクト) ?(?:に|で)(?:は)? ?(?:1 ?(?:つ|台|個|件)|一つ)(?!ずつ)/g),
  },
} as const satisfies Record<string, Rule>;

export type RuleName = keyof typeof RULES;
const RULE_NAMES = Object.keys(RULES) as [RuleName, ...RuleName[]];

const count = z.int().min(1);
export const ledgerForm = z.strictObject({
  /** 今ある、まだ直していない所。検査ごとの、ファイルと数 */
  known: z.record(z.enum(RULE_NAMES), z.record(z.string(), count)),
  /** 決まりに合う使い方。数のほかに、理由を必ず書く */
  allowed: z.array(z.strictObject({ rule: z.enum(RULE_NAMES), path: z.string(), count, reason: z.string().trim().min(1) })),
});
export type Ledger = z.infer<typeof ledgerForm>;

/** 数の違うファイル 1 つ。`lines` は今当たった行、`expected` は覚えた数と許した数の合計 */
export type RuleFinding = { readonly rule: RuleName; readonly path: string; readonly lines: readonly number[]; readonly expected: number };

/** 当たった数が、覚えた数と許した数の合計と違うファイル */
export function ruleFindings(files: readonly SourceFile[], { known, allowed }: Ledger): RuleFinding[] {
  return RULE_NAMES.flatMap((rule) => {
    const expected = new Map(Object.entries(known[rule]));
    for (const entry of allowed) if (entry.rule === rule) expected.set(entry.path, (expected.get(entry.path) ?? 0) + entry.count);
    const found = new Map(files.map(({ path, text }) => [path, RULES[rule].find(text).sort((a, b) => a - b)]));
    // 消したか名前を変えたファイルの覚えた数も、違いとして出す
    return [...new Set([...found.keys(), ...expected.keys()])]
      .map((path) => ({ rule, path, lines: found.get(path) ?? [], expected: expected.get(path) ?? 0 }))
      .filter(({ lines, expected: remembered }) => lines.length !== remembered);
  });
}

/** 落ちたときの文。決まりの場所と、当たりごとの直し方を出す */
export function reportOf(findings: readonly RuleFinding[]): string {
  const entries = findings.map(({ rule, path, lines, expected }) => {
    const at = lines.length === 0 ? "" : `（行 ${lines.join("・")}）`;
    const head = `${path}: ${RULES[rule].title}\n  今は ${String(lines.length)} か所${at}、覚えた数は ${String(expected)}`;
    return lines.length > expected
      ? `${head}\n  直し方: ${RULES[rule].fix}\n  決まりに合う使い方なら、${LEDGER_FILE} の allowed に { "rule": "${rule}", "path", "count", "reason" } を足し、reason に理由を書く`
      : `${head}\n  直し方: 減った分だけ、${LEDGER_FILE} の known.${rule}（許した所なら allowed）の数を減らす。0 になったら行を消す`;
  });
  return [`通す・止めるの決まり（${RULES_DOC}）の検査で、覚えた数と違う所がある`, ...entries].join("\n\n");
}

/** リポジトリの中の、見る置き場のファイル。まだコミットしていないファイルも入り、消したファイルと生成物は入らない */
export function scopedFiles(root: string): SourceFile[] {
  const pathsOf = (...options: string[]): string[] => {
    const listed = runGit(["-C", root, "ls-files", "-z", ...options, "--", ...SCOPE]);
    if (listed.status !== 0) throw new Error(`git ls-files が終了コード ${String(listed.status)} で失敗した`);
    return listed.stdout.split("\0").filter((path) => path !== "" && !path.includes(".generated."));
  };
  const deleted = new Set(pathsOf("--deleted"));
  return pathsOf("--cached", "--others", "--exclude-standard", "--deduplicate")
    .filter((path) => !deleted.has(path))
    .map((path) => ({ path, text: readFileSync(join(root, path), "utf8") }));
}

export const readLedger = (root: string): Ledger => ledgerForm.parse(JSON.parse(readFileSync(join(root, LEDGER_FILE), "utf8")));

// モジュールが直に起動されたときだけ動かす
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const findings = ruleFindings(scopedFiles(root), readLedger(root));
  if (findings.length > 0) {
    console.error(reportOf(findings));
    process.exitCode = 1;
  }
}
