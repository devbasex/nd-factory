/**
 * NDF の契約の照合（詳細設計 docs/nd-factory/detail/ndf-contract.md）。
 *
 * NDF のリポジトリから、`ndf-pin.json` の固定の点と既定の枝の先端の 2 つのコミットの `ndf run` のスキーマを取り、
 * nd ランタイムが打つ引数と読む項目（`@nd-factory/contracts/ndf-run`）と照らす。
 *
 *     node tools/checks/src/ndf-contract-check.ts [--root <作業の木>] [--summary <要約のファイル>]
 *
 * 終了コード: 0 固定の点で食い違いが無い（先端の食い違いは要約に並べるだけ）、1 固定の点で食い違う、
 * 2 引数の誤り・固定の点の契約を読めない・要約を書けない。
 */

import { appendFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { parseLocalEnvDefinition } from "@nd-factory/contracts/local-env-definition";
import { NDF_RUN_STATUS_VERSIONS, NDF_STATUS_ARGS, NDF_STATUS_RESULTS, NDF_STOP_RESULTS, NDF_SUPERVISOR_STATUS_VERSIONS, ndfRunArgs, ndfRunOnceArgs, type NdfRunCommand, ndfStatusItem, ndfStatusOutput } from "@nd-factory/contracts/ndf-run";
import { Ajv2020 } from "ajv/dist/2020.js";
import { z } from "zod";

import {
  ARGS_PATH,
  CONTRACT_DIR,
  ContractFetchError,
  type ContractFiles,
  fetchContract,
  NDF_REPO_URL,
  readPinnedCommit,
  RESULT_PATH,
  VERSION_SOURCES,
  type VersionSource,
  withFixedContract,
} from "./ndf-contract-fetch.ts";

/** 食い違い。`check` は照らすことの番号（詳細設計の 1〜6）、`path` は NDF のリポジトリの中の契約のファイル（5 はコード、6 は見本）のパス */
export type ContractFinding = { check: 1 | 2 | 3 | 4 | 5 | 6; path: string; id?: string; detail: string };

const schemaNode = z.record(z.string(), z.unknown());
/** 引数 1 つの形。`items` は、並びで受ける引数（位置引数の `issues`）の 1 件の形 */
const argNode = z.looseObject({ type: z.string(), items: z.looseObject({ type: z.unknown() }).optional() });
const argsSchema = z.looseObject({ oneOf: z.tuple([z.looseObject({ properties: z.record(z.string(), argNode) })]) });
const resultSchema = z.looseObject({
  properties: z.looseObject({
    metrics: z.looseObject({ properties: schemaNode }),
    items: z.looseObject({ items: z.looseObject({ properties: z.looseObject({ result: z.looseObject({ enum: z.array(z.string()) }) }) }) }),
  }),
});

/** nd ランタイムが打つもの。理由は、引数に見える文で照らす */
const COMMANDS: readonly NdfRunCommand[] = [
  { kind: "approve", issue: 12 },
  { kind: "reject", issue: 12, reason: "--approve" },
];

/** `--status` の結果の見本。読む項目をすべて持つ */
const ITEM_SAMPLE = {
  kind: "issue",
  name: "#12",
  step: "merge",
  reason: "承認待ち",
  pr: 34,
  usd: 1.25,
  updated_at: "2026-01-02T03:04:05+00:00",
  unmet: ["実機の確かめ"],
  approval: { what: "merge", pr: "https://github.com/acme/app/pull/34", summary: null, diff: "diff --git" },
};

/** 契約のファイルの `$id`。相対の参照（`$ref`）を、NDF のリポジトリの中の置き場から引くためだけに使う */
const schemaId = (path: string): string => `https://ndf.invalid/${CONTRACT_DIR}/${path}`;

/** スキーマに通らない所を返す関数を作る（通れば null）。`refs` は、スキーマが参照する契約のファイル。スキーマの読み込みは重いので、見本ごとに繰り返さない */
function schemaChecker(schema: Record<string, unknown>, refs: readonly Record<string, unknown>[] = []): (value: unknown) => string | null {
  try {
    // 上流だけの語（`x-ndf-positional`）で止めない。形式（`date-time` など）は見本を読む側（zod）が確かめる
    const ajv = new Ajv2020({ strict: false, validateFormats: false });
    for (const ref of refs) ajv.addSchema(ref);
    const validate = ajv.compile(schema);
    return (value) => (validate(value) ? null : ajv.errorsText(validate.errors));
  } catch (error) {
    const unreadable = `スキーマを読めない: ${(error as Error).message}`;
    return () => unreadable;
  }
}

/** 引数の配列を、スキーマが形を決めるオブジェクトへ直す。知らない引数はそのまま載せ、スキーマに落とさせる */
function argsObject(args: readonly string[], properties: Record<string, z.infer<typeof argNode>>): Record<string, unknown> {
  const rest = args.slice(args.indexOf("run") + 1);
  const object: Record<string, unknown> = {};
  // 打つのは文字列なので、スキーマが整数と決めたときだけ数に直す。番号の型は NDF の版で違う（12.16.0 から、`#R番号` も受ける文字列）
  const typed = (type: unknown, value: string | undefined) => (type === "integer" ? Number(value) : value);
  const issues: unknown[] = [];
  for (let arg = rest.shift(); arg !== undefined; arg = rest.shift()) {
    if (!arg.startsWith("--")) {
      issues.push(typed(properties.issues?.items?.type, arg));
      continue;
    }
    const [name = "", ...inline] = arg.split("=");
    const type = properties[name]?.type ?? "boolean";
    object[name] = inline.length === 0 && type === "boolean" ? true : typed(type, inline.length > 0 ? inline.join("=") : rest.shift());
  }
  return issues.length === 0 ? object : { issues, ...object };
}

/** 1: 打つ引数が、引数のスキーマに通る */
function checkArgs(files: ContractFiles): ContractFinding[] {
  const path = `${CONTRACT_DIR}/${ARGS_PATH}`;
  const parsed = argsSchema.safeParse(files.json[ARGS_PATH]);
  if (!parsed.success) return [{ check: 1, path, detail: "契約のファイルの形が読めない" }];
  const form = parsed.data.oneOf[0];
  const errorOf = schemaChecker(form);
  return [...COMMANDS.map((command) => ({ id: command.kind, args: ndfRunArgs(command) })), { id: "run_once", args: ndfRunOnceArgs(12) }, { id: "status", args: [...NDF_STATUS_ARGS] }].flatMap(({ id, args }) => {
    const error = errorOf(argsObject(args, form.properties));
    return error === null ? [] : [{ check: 1 as const, path, id, detail: `打つ引数がスキーマに通らない: ${error}` }];
  });
}

/** 2〜4: 読む項目がある、`result` の値が訳し方の表と同じ、スキーマに通る見本を読める */
function checkResult(files: ContractFiles): ContractFinding[] {
  const path = `${CONTRACT_DIR}/${RESULT_PATH}`;
  const parsed = resultSchema.safeParse(files.json[RESULT_PATH]);
  if (!parsed.success) return [{ check: 2, path, detail: "契約のファイルの形が読めない" }];
  const { metrics, items } = parsed.data.properties;
  // 結果のスキーマが参照するファイル（承認の材料の形など）。読めたものをすべて渡す
  const refs = Object.entries(files.json).flatMap(([ref, body]) => {
    const node = ref === ARGS_PATH || ref === RESULT_PATH ? undefined : schemaNode.safeParse(body).data;
    return node === undefined ? [] : [{ ...node, $id: schemaId(ref) }];
  });
  const findings: ContractFinding[] = [];

  const read = [
    ...Object.keys(ndfStatusOutput.shape.metrics.shape).map((name) => ({ name: `metrics.${name}`, known: name in metrics.properties })),
    ...Object.keys(ndfStatusItem.shape).map((name) => ({ name: `items[].${name}`, known: name in items.items.properties })),
  ];
  for (const { name, known } of read) if (!known) findings.push({ check: 2, path, id: name, detail: "読む項目がスキーマに無い" });

  const values = items.items.properties.result.enum;
  const translated: string[] = [...NDF_STATUS_RESULTS, ...NDF_STOP_RESULTS];
  for (const value of values.filter((name) => !translated.includes(name))) findings.push({ check: 3, path, id: value, detail: "訳し方を決めていない result の値がある" });
  for (const value of translated.filter((name) => !values.includes(name))) findings.push({ check: 3, path, id: value, detail: "訳す result の値がスキーマに無い" });

  const errorOf = schemaChecker({ $id: schemaId(RESULT_PATH), type: "object", properties: { metrics, items } }, refs);
  for (const result of NDF_STATUS_RESULTS) {
    const sample = { metrics: { status_version: 1 }, items: [{ ...ITEM_SAMPLE, result }] };
    const error = errorOf(sample);
    if (error !== null) findings.push({ check: 4, path, id: result, detail: `読める見本がスキーマに通らない: ${error}` });
    const output = ndfStatusOutput.safeParse(sample);
    if (!output.success || !output.data.items.every((item) => ndfStatusItem.safeParse(item).success)) {
      findings.push({ check: 4, path, id: result, detail: "スキーマに通る見本を読めない" });
    }
  }
  return findings;
}

/** 読み方を知っている形の版。nd ランタイムが読むものと同じ値を使う */
const READABLE_VERSIONS: Readonly<Record<VersionSource, readonly number[]>> = { run: NDF_RUN_STATUS_VERSIONS, supervisor: NDF_SUPERVISOR_STATUS_VERSIONS };

/** 5: その NDF が返す形の版（`metrics.status_version`）を、nd ランタイムが読める（#1608） */
function checkVersions(files: ContractFiles): ContractFinding[] {
  return (Object.keys(VERSION_SOURCES) as VersionSource[]).flatMap((kind) => {
    const { path, name } = VERSION_SOURCES[kind];
    const value = files.versions[kind];
    if (value === null) return [{ check: 5 as const, path, id: kind, detail: `形の版（${name}）を読めない` }];
    return READABLE_VERSIONS[kind].includes(value) ? [] : [{ check: 5 as const, path, id: kind, detail: `読めない形の版 ${value} を返す（読める版: ${READABLE_VERSIONS[kind].join("・")}）` }];
  });
}

/** 6: NDF が配る環境定義の見本を、nd ランタイムが受ける（#2903） */
function checkLocalEnvSamples(files: ContractFiles): ContractFinding[] {
  return Object.entries(files.samples).flatMap(([path, text]) => {
    if (text === null) return [{ check: 6 as const, path, detail: "環境定義の見本が無い" }];
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return [{ check: 6 as const, path, detail: "環境定義の見本が JSON でない" }];
    }
    const parsed = parseLocalEnvDefinition(value);
    return parsed.ok ? [] : parsed.violations.map((violation) => ({ check: 6 as const, path, id: violation.path, detail: `環境定義の見本を受けない: ${violation.rule}` }));
  });
}

/** 照らすこと 1〜6 を照らし、食い違いを返す */
export function compareContract(files: ContractFiles): ContractFinding[] {
  return [...checkArgs(files), ...checkResult(files), ...checkVersions(files), ...checkLocalEnvSamples(files)];
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll(/\r?\n/g, " ");
}

/** 要約の Markdown。行（`read:`・`checked:`）、固定の点と先端の食い違いの表を並べる */
function renderSummary(fixed: ContractFinding[], tip: ContractFinding[] | null, notes: string[]): string {
  const out = ["## NDF の契約の照合", ""];
  for (const note of notes) out.push(`- ${cell(note)}`);
  if (tip === null) out.push("- 先端は照らさなかった（既定の枝の先端の契約を読めなかった）");
  out.push("");
  const rows = [
    ...fixed.map((f) => ({ where: "固定の点", f })),
    ...(tip ?? []).map((f) => ({ where: "先端", f })),
  ];
  if (rows.length === 0) {
    out.push("食い違いの行は無い。", "");
    return out.join("\n");
  }
  out.push("| 照らした先 | # | 契約のファイル | id | 食い違い |", "| --- | --- | --- | --- | --- |");
  for (const { where, f } of rows) {
    out.push(`| ${where} | ${f.check} | ${cell(f.path)} | ${cell(f.id ?? "")} | ${cell(f.detail)} |`);
  }
  out.push("");
  return out.join("\n");
}

function formatFinding(where: "fixed" | "tip", f: ContractFinding): string {
  return `mismatch: ${where} ${f.check} ${f.path}${f.id === undefined ? "" : ` ${f.id}`}: ${f.detail}`;
}

/** テストが差し替える依存。省けば本物の NDF のリポジトリを使う */
export type MainOptions = { repoUrl?: string };

/** 要約のファイルが指定されていれば要約を追記する。書けなければ理由を出して false を返す（呼び手は終了コード 2 で終える） */
async function appendSummary(summaryPath: string | undefined, render: () => string): Promise<boolean> {
  if (summaryPath === undefined) return true;
  try {
    await appendFile(summaryPath, render());
  } catch (error) {
    process.stderr.write(`error: 要約のファイルに書けない: ${(error as Error).message}\n`);
    return false;
  }
  return true;
}

/** 取得・照らし・要約・終了コードをつなぐ */
export async function mainNdfContractCheck(
  argv: string[],
  env: NodeJS.ProcessEnv,
  options: MainOptions = {},
): Promise<number> {
  let rootArg: string | undefined;
  let summaryPath: string | undefined;
  try {
    const { values } = parseArgs({
      args: argv,
      options: { root: { type: "string" }, summary: { type: "string" } },
      strict: true,
    });
    rootArg = values.root;
    summaryPath = values.summary;
  } catch (error) {
    process.stderr.write(`usage: ndf-contract [--root <作業の木>] [--summary <要約のファイル>]: ${(error as Error).message}\n`);
    return 2;
  }
  const root = resolve(rootArg ?? process.cwd());
  const repoUrl = options.repoUrl ?? NDF_REPO_URL;

  let pinned: string;
  try {
    pinned = await readPinnedCommit(root);
  } catch (error) {
    process.stderr.write(`error: 固定の点を読めない: ${(error as Error).message}: ${root}\n`);
    return 2;
  }

  return withFixedContract(env, "ndf-contract-", pinned, repoUrl, async (fixed, work) => {
    let tip: ContractFiles | null = null;
    try {
      tip = await fetchContract({ kind: "tip" }, repoUrl, join(work, "tip"));
    } catch (error) {
      if (!(error instanceof ContractFetchError)) throw error;
      process.stderr.write(`warning: 既定の枝の先端の契約を読めず、先端は照らさなかった: ${error.message}\n`);
    }

    // 読めたコミットを先に出す
    const lines = [`read: fixed ${fixed.commit}`, ...(tip === null ? [] : [`read: tip ${tip.commit}`])];
    const fixedFindings = compareContract(fixed);
    lines.push(`checked: fixed ${fixed.commit} 1-6`);
    let tipFindings: ContractFinding[] | null = null;
    if (tip !== null) {
      tipFindings = compareContract(tip);
      lines.push(`checked: tip ${tip.commit} 1-6`);
    }
    const code = fixedFindings.length > 0 ? 1 : 0;

    const output = [
      ...lines,
      ...fixedFindings.map((f) => formatFinding("fixed", f)),
      ...(tipFindings ?? []).map((f) => formatFinding("tip", f)),
    ];
    process.stdout.write(`${output.join("\n")}\n`);
    if (!(await appendSummary(summaryPath, () => renderSummary(fixedFindings, tipFindings, lines)))) return 2;
    if (fixedFindings.length > 0) {
      process.stderr.write(`固定の点 ${fixed.commit} の NDF の契約と、使う形が ${fixedFindings.length} 件食い違う\n`);
    }
    return code;
  });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await mainNdfContractCheck(process.argv.slice(2), process.env);
}
