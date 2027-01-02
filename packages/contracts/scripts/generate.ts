import type { Dirent } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { approvalEvidence } from "../src/approval-evidence.ts";
import { CONNECTORS } from "../src/connectors.ts";
import { EXIT_CODES } from "../src/exit-codes.ts";
import { helpCatalog, helpPage } from "../src/help.ts";
import type { OperationDef } from "../src/operation.ts";
import { SECRET_TOOLS } from "../src/secret-tools.ts";
import { type Settings, settingsSchema } from "../src/settings.ts";
import type * as Artifacts from "./artifacts.ts";
import { GenerateError } from "./generate-error.ts";
import { missionScenarioList, readPluginFiles, secretToolsGuideFiles } from "./mission-scenarios.ts";

// 形の正本から生成物を作る（設定の 3 つと、承認の証拠とヘルプの目次の JSON Schema と、操作の表からの generated/*）。手で直すと次の check で差が出るため、直すのは正本の側だけにする

export const SCHEMA_PATH = "packages/contracts/schema/settings.schema.json";
export const EVIDENCE_SCHEMA_PATH = "packages/contracts/schema/approval-evidence.schema.json";
const HELP_SCHEMA_PATH = "packages/contracts/schema/help.schema.json";
const HELP_PAGE_SCHEMA_PATH = "packages/contracts/schema/help-page.schema.json";
export const EXAMPLE_PATH = "infra/settings.example.json";
export const SETUP_DOC_PATH = "docs/operations/setup.md";

export const GENERATED_DIR = "packages/contracts/generated";
export const DUMMY_DIR = `${GENERATED_DIR}/dummy`;

// ミッションシナリオの正本。操作の表と同じく、書き出す先でなくこのリポジトリのものを読む
const MISSION_SCENARIOS_DIR = fileURLToPath(new URL("../data/mission-scenarios", import.meta.url));
// 開発のセッションにだけ置く Skill（docs/nd-factory/mission-setting-plans.md の「設定の口の Skill」）
const SESSION_SKILLS_DIR = fileURLToPath(new URL("../data/session-skills", import.meta.url));
// 利用者のクラウドの準備のスクリプト（docs/nd-factory/detail/secrets.md の「準備のスクリプト」）
const CLOUD_SETUP_DIR = fileURLToPath(new URL("../data/cloud-setup", import.meta.url));
// シークレットの発行の手順などの文の正本。登録のページと同じ文を、手順書にも渡す
const secretMessages = async (locale: "ja" | "en"): Promise<unknown> => JSON.parse(await readFile(new URL(`../../../apps/web/src/i18n/messages/${locale}/screens/secrets.json`, import.meta.url), "utf8"));

export const EXIT_BEGIN = "<!-- exit-codes:begin -->";
export const EXIT_END = "<!-- exit-codes:end -->";

// 見本は作り物の値だけにする。client_id は人が秘密の器へ値を入れた後に足すキーなので、見本に入れない
// インフラのキーは既定と同じ値で書き、どのキーを書けるかを見本で示す
const EXAMPLE: Settings = {
  prefix: "acme",
  environment: "test",
  login: { google: {} },
  budget: { monthly_usd: 30, scope: "tags" },
  ops: { notify_emails: [] },
};

export { GenerateError };

type Mode = "write" | "check";

// これを超えるオブジェクトと配列は、要素の間に空行を入れる。gitleaks はファイルを約 100 KB ごとに、近くの空行（25 KB 先まで）で区切って読み、
// 空行が無いと数の途中で切って、その後ろの 12 桁を AWS のアカウント ID と誤って当てる（#557）
const SPACED_BYTES = 16_000;

/** 2 字下げの JSON。値の大きさだけで空行の場所を決め、ほかの所の変更で空行が動かないようにする */
function spaced(value: unknown, indent: string): string {
  const text = JSON.stringify(value, null, 2).replaceAll("\n", `\n${indent}`);
  if (typeof value !== "object" || value === null || Buffer.byteLength(text) <= SPACED_BYTES) return text;
  const inner = `${indent}  `;
  const items = Array.isArray(value)
    ? value.map((v) => spaced(v, inner))
    : Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${spaced(v, inner)}`);
  return `${text[0]}\n${inner}${items.join(`,\n\n${inner}`)}\n${indent}${text.at(-1)}`;
}

/** 生成物の JSON の文字列。読み直した値を渡し、undefined の項目などを JSON.stringify と同じに扱う */
export function json(value: unknown): string {
  return `${spaced(JSON.parse(JSON.stringify(value)), "")}\n`;
}

/** generated/ の JSON の文字列。小さくするために字下げを除く。改行は残し、差分とマージを行ごとに保つ（#2952）。文字列の中の改行は \n と書かれるので、行の頭の空白は字下げだけである */
export function flatJson(value: unknown): string {
  return json(value).replace(/\n +/g, "\n");
}

function schemaText(schema: z.ZodType): string {
  return json(z.toJSONSchema(schema));
}

function exampleText(): string {
  const checked = settingsSchema.safeParse(EXAMPLE);
  if (!checked.success) throw new GenerateError("見本が設定のファイルの形に合わない");
  return json(EXAMPLE);
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|");
}

function exitTable(): string {
  const rows = EXIT_CODES.map((c) => `| ${c.code} | \`${c.name}\` | ${cell(c.meaning)} | ${cell(c.aws_write)} |`);
  return ["| 終了コード | 名前 | 意味 | AWS へ書いたか |", "| --- | --- | --- | --- |", ...rows].join("\n");
}

function minimalSetupDoc(): string {
  return `# 設置の手順\n\n${EXIT_BEGIN}\n${EXIT_END}\n`;
}

// 印の間だけを表へ置き換える。印の外は別の手で書く本文なので触らない
function setupDocText(current: string | null): string {
  const base = current ?? minimalSetupDoc();
  const begin = base.indexOf(EXIT_BEGIN);
  const end = base.indexOf(EXIT_END);
  if (begin < 0 || end < 0 || end < begin) {
    throw new GenerateError(`${SETUP_DOC_PATH} に ${EXIT_BEGIN} と ${EXIT_END} の印が順に無い`);
  }
  const head = base.slice(0, begin + EXIT_BEGIN.length);
  const tail = base.slice(end);
  return `${head}\n${exitTable()}\n${tail}`;
}

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

// 見本の問題を表に出す数。残りは件数だけを出す
const SHOWN_PROBLEMS = 10;

// 操作の表からの生成物。見本の照らしで外れれば何も書かずに投げる（終了コード 2）
export async function operationFiles(ops: readonly OperationDef[]): Promise<Array<[string, string]>> {
  // 操作の表とデータの読み込みの誤り（印の食い違い）も、ここで投げて終了コード 2 にするため、組む関数は呼ぶときに読む
  const a = await import("./artifacts.ts");
  const problems = [...a.checkExamples(ops), ...a.checkAfter(ops)];
  if (problems.length > 0) {
    const shown = problems.slice(0, SHOWN_PROBLEMS).map((p) => `${p.operation} の ${p.scene}[${p.index}]: ${p.problem}`);
    throw new GenerateError(`見本の照らしで ${problems.length} 件の問題がある\n${shown.join("\n")}`);
  }
  try {
    return buildOperationFiles(a, ops);
  } catch (e) {
    // 組み立ての例外のメッセージは、形の ID（.meta({ id }) の値）などをそのまま含みうる。標準エラーと CI のログに値を残さないよう、
    // 自前の診断（GenerateError。値を載せない）のほかは、例外の種類だけの診断に置き換える
    if (e instanceof GenerateError) throw e;
    throw new GenerateError(`操作の表から生成物を組み立てられない（${a.errorKindOf(e)}）`);
  }
}

function buildOperationFiles(a: typeof Artifacts, ops: readonly OperationDef[]): Array<[string, string]> {
  const schemas = a.buildOperationSchemas(ops);
  const dummies = ops.map((op) => [op.name, a.buildDummy(op)] as const);
  const index = Object.fromEntries(dummies.map(([name, doc]) => [name, doc === null ? null : `${name}.json`]));
  return [
    [`${GENERATED_DIR}/operations.schema.json`, flatJson(schemas)],
    [`${GENERATED_DIR}/openapi.json`, flatJson(a.buildOpenApi(ops))],
    [`${GENERATED_DIR}/mcp-tools.json`, flatJson(a.buildMcpTools(ops, schemas))],
    [`${GENERATED_DIR}/routes.json`, flatJson(a.buildRoutes(ops))],
    [`${DUMMY_DIR}/index.json`, flatJson(index)],
    ...dummies.flatMap(([name, doc]): Array<[string, string]> => (doc === null ? [] : [[`${DUMMY_DIR}/${name}.json`, flatJson(doc)]])),
  ];
}

// 一覧はフロントが、ファイルの中身は nd ランタイムが読む。フロントに手順書の本文を束ねないよう、ファイルを分ける
async function missionScenarioFiles(): Promise<Array<[string, string]>> {
  const files = { ...(await readPluginFiles(MISSION_SCENARIOS_DIR)), ...(await secretToolsGuideFiles(SECRET_TOOLS, secretMessages)) };
  return [
    [`${GENERATED_DIR}/mission-scenarios.json`, flatJson(missionScenarioList(files))],
    [`${GENERATED_DIR}/mission-scenario-files.json`, flatJson(files)],
  ];
}

// ログインの型の種類の ID とオリジン。拡張機能が、Cookie を渡してよいサイトの一覧として束ねる。宣言の全部を束ねると、ほかの型の種類を足すたびに、ストアへ出し直すことになる
const connectorLogins = (): [string, string] => [`${GENERATED_DIR}/connector-logins.json`, flatJson(Object.fromEntries(CONNECTORS.flatMap((one) => (one.type === "login" ? [[one.id, one.origin]] : []))))];

// generated/dummy/ の直下の通常のファイルで、名前が .json で終わり、どの操作にも当たらないもの。
// 生成が書くのはこの形だけなので、サブディレクトリや .json でない補助のファイルは対象にせず消さない
async function staleDummies(root: string, wanted: ReadonlySet<string>): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(join(root, DUMMY_DIR), { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  return entries
    .filter((d) => d.isFile() && d.name.endsWith(".json"))
    .map((d) => `${DUMMY_DIR}/${d.name}`)
    .filter((rel) => !wanted.has(rel))
    .sort();
}

export async function generateArtifacts(root: string, mode: Mode): Promise<string[]> {
  const { OPERATIONS } = await import("../src/operations/index.ts");
  return generateArtifactsFor(root, mode, OPERATIONS);
}

// 操作の表を渡して生成する。generateArtifacts は操作の表（OPERATIONS）でこれを呼び、テストは表を変えて呼ぶ。
// 操作の表の組み立ては 1 回に 1 秒を超えるので、ファイルの扱いだけを見るテストは、組み立て済みの結果を返す関数を build に渡す
export async function generateArtifactsFor(root: string, mode: Mode, ops: readonly OperationDef[], build: typeof operationFiles = operationFiles): Promise<string[]> {
  const currentSetup = await readOrNull(join(root, SETUP_DOC_PATH));
  let setupWanted: string | null;
  try {
    setupWanted = setupDocText(currentSetup);
  } catch (e) {
    // check では印の無い文書も「違う」として返し、write では書き換えずに止める
    if (mode === "check" && e instanceof GenerateError) setupWanted = null;
    else throw e;
  }
  const wanted: Array<[string, string | null]> = [
    [SCHEMA_PATH, schemaText(settingsSchema)],
    [EXAMPLE_PATH, exampleText()],
    [SETUP_DOC_PATH, setupWanted],
    [EVIDENCE_SCHEMA_PATH, schemaText(approvalEvidence)],
    [HELP_SCHEMA_PATH, schemaText(helpCatalog)],
    [HELP_PAGE_SCHEMA_PATH, schemaText(helpPage)],
    ...(await missionScenarioFiles()),
    [`${GENERATED_DIR}/session-skill-files.json`, flatJson(await readPluginFiles(SESSION_SKILLS_DIR))],
    [`${GENERATED_DIR}/cloud-setup-files.json`, flatJson(await readPluginFiles(CLOUD_SETUP_DIR))],
    connectorLogins(),
    ...(await build(ops)),
  ];
  const stale = await staleDummies(root, new Set(wanted.map(([rel]) => rel)));

  if (mode === "check") {
    const differ: string[] = [];
    for (const [rel, text] of wanted) {
      const current = rel === SETUP_DOC_PATH ? currentSetup : await readOrNull(join(root, rel));
      if (text === null || current !== text) differ.push(rel);
    }
    return [...differ, ...stale];
  }

  for (const rel of stale) await rm(join(root, rel), { force: true });
  for (const [rel, text] of wanted) {
    if (text === null) continue;
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, text);
  }
  return [];
}

async function main(argv: string[]): Promise<number> {
  const mode = argv[0];
  if (argv.length !== 1 || (mode !== "write" && mode !== "check")) {
    process.stderr.write("使い方: node packages/contracts/scripts/generate.ts write|check\n");
    return 2;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  try {
    const differ = await generateArtifacts(root, mode);
    if (differ.length > 0) {
      for (const p of differ) process.stdout.write(`${p}\n`);
      process.stderr.write("生成物が形の正本と違う。npm run generate を打ってコミットし直す\n");
      return 1;
    }
    return 0;
  } catch (e) {
    process.stderr.write(`${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}\n`);
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
