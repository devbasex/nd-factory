import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lostDataResources } from "../lib/deploy-guard.ts";
import { stackName } from "../lib/naming.ts";
import { loadSettingsFile } from "../lib/settings-file.ts";

// Pull Request が、データを持つ資源をアプリのスタックから消すか置き換えないかの検査（#1931。設計は docs/nd-factory/detail/pipeline.md の
// 「データを持つ資源の置き換えと削除」）。CI の synth が、マージ先と、マージ先に合わせた先端を同じ手順（npm run synth）で合成してから打つ。
//
//     node infra/bin/data-loss-check.ts <マージ先の木> <先端の木>
//
// 判定は反映の直前の検査（deploy-guard.ts）のものを使う。AWS は呼ばない。
// 終了コード: 0 消えも置き換わりもしないか、どれも承認の記録がある、1 記録の無い資源がある・読めない

/** A7 の承認の記録。先端で足した行だけが効き、マージ先に既にある行は次の削除を通さない */
const APPROVALS = "infra/data-loss-approvals.json";
const PROCEDURE = "docs/operations/pipeline-approval.md#データを持つ資源を置き換えるか消す反映";
/** npm run synth（infra/package.json）が読む設定のファイル */
const SYNTH_SETTINGS = "infra/test/fixtures/settings.json";

type Approval = { id: string; type: string; approval: string };

function isApproval(value: unknown): value is Approval {
  const v = value as Partial<Approval> | null;
  return typeof v?.id === "string" && typeof v.type === "string" && typeof v.approval === "string" && /^https:\/\/github\.com\/\S+$/.test(v.approval);
}

/** 承認の記録を読む。ファイルが無い木（この検査を足す前）では空 */
function approvalsOf(tree: string): Approval[] {
  const file = join(tree, APPROVALS);
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed) || !parsed.every(isApproval)) {
    throw new Error(`${APPROVALS} の形が違う（id・type・approval の組の並びで、approval は承認を書いた GitHub の URL）`);
  }
  return parsed;
}

function appTemplateOf(tree: string): unknown {
  const name = stackName(loadSettingsFile(join(tree, SYNTH_SETTINGS)), "app");
  return JSON.parse(readFileSync(join(tree, "infra/cdk.out", `${name}.template.json`), "utf8"));
}

/** 消えるか置き換わる資源のうち、先端で足した承認の記録が無いもの */
export function unapprovedLosses(base: string, head: string): Array<{ id: string; type: string }> {
  const keyOf = ({ id, type, approval }: Approval) => JSON.stringify([id, type, approval]);
  const old = new Set(approvalsOf(base).map(keyOf));
  const added = approvalsOf(head).filter((a) => !old.has(keyOf(a)));
  return lostDataResources(appTemplateOf(base), appTemplateOf(head)).filter(({ id, type }) => !added.some((a) => a.id === id && a.type === type));
}

/** 落ちたときに出す文 */
export function reportOf(lost: ReadonlyArray<{ id: string; type: string }>): string {
  return [
    "data-loss-check: データを持つ資源を、アプリのスタックから消すか置き換える",
    ...lost.map(({ id, type }) => `  ${id}（${type}）`),
    "意図しないなら、置き換えない形に直す。意図どおりなら、マージの前に持ち主の承認（A7）を受け、承認の記録と、環境の設定の pipeline.approved_data_loss を足す",
    `  手順: ${PROCEDURE}`,
    `  記録: ${APPROVALS}`,
  ].join("\n");
}

if (import.meta.main) {
  const [base, head] = process.argv.slice(2);
  if (!base || !head) throw new Error("マージ先の木と先端の木の指定が無い");
  const lost = unapprovedLosses(base, head);
  if (lost.length > 0) {
    console.error(reportOf(lost));
    process.exitCode = 1;
  } else {
    console.log("data-loss-check: 承認の記録の無い、データを持つ資源の削除と置き換えは無い");
  }
}
