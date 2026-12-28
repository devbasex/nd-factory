import { join } from "node:path";
import { parseArgs } from "node:util";
import { commitOf, compare, git, type Base, type Comparison } from "./browser-extension-changes.ts";
import { packExtension, type Package } from "./browser-extension-plugin.ts";
import { statusLines, Stop, versionsOf, withStore, type ItemStatus, type StoreDeps } from "./chrome-web-store.ts";

// 拡張機能の新しい版を Chrome ウェブストアの審査へ出す（docs/operations/browser-extension-store.md の「次の版を出す」）。
//   npm run extension:submit                          送らずに、違いと確認の値を出す（終了コードは 1）
//   npm run extension:submit -- --data-unchanged      権限・文・図が同じ版を出す。集めるデータが変わらないと AI が判断したときに付ける
//   npm run extension:submit -- --confirm <確認の値>   オーナーが承認した版を出す
// 終了コード: 0 送った・1 止まった・2 引数か環境変数の誤り

const REPO = join(import.meta.dirname, "../../..");

type Approval = { dataUnchanged: boolean; confirm: string | undefined };
export type SubmitDeps = StoreDeps & { repo: string; pack: () => Promise<Pick<Package, "version" | "zip" | "history">> };

function parseApproval(argv: readonly string[]): Approval | undefined {
  try {
    const { values } = parseArgs({ args: [...argv], options: { "data-unchanged": { type: "boolean", default: false }, confirm: { type: "string" } } });
    return values["data-unchanged"] && values.confirm !== undefined ? undefined : { dataUnchanged: values["data-unchanged"], confirm: values.confirm };
  } catch {
    return undefined;
  }
}

function requireMain(repo: string): void {
  if (git(repo, "status", "--porcelain") !== "") throw new Stop("コミットしていない変更がある。main の最新の、変更の無い作業場所で打つ");
  if (git(repo, "rev-list", "-n", "1", "HEAD", "--not", "origin/main") !== "") throw new Stop("今のコミットが origin/main に入っていない。main の最新の作業場所で打つ");
}

const newer = (version: string, than: string): boolean => version.localeCompare(than, "en", { numeric: true }) > 0;

function requireNewer(version: string, { publishedItemRevisionStatus: published, submittedItemRevisionStatus: submitted }: ItemStatus): void {
  const last = submitted ?? published;
  if (last === undefined) return;
  const versions = versionsOf(last);
  if (versions.length === 0) throw new Stop("最後に提出した版のバージョンを読めない");
  const notOlder = versions.find((one) => !newer(version, one));
  if (notOlder !== undefined) throw new Stop(`出す版 ${version} が、最後に提出した版 ${notOlder} より新しくない`);
}

function requireApproval({ dataUnchanged, confirm }: Approval, { same, decided, confirmation }: Comparison): void {
  if (confirm !== undefined) {
    if (confirm !== confirmation) throw new Stop("確認の値が、今の中身と合わない。承認の後に中身が変わったので、もう一度承認を受ける");
    return;
  }
  if (!dataUnchanged) throw new Stop("何も送っていない。集めるデータが変わらない版は --data-unchanged を、オーナーが承認した版は --confirm <確認の値> を付ける");
  if (!decided) throw new Stop("比べる版を 1 つに決められないので、変わらない版として出せない。オーナーの承認を受ける");
  if (!same) throw new Stop("権限・文・図のどれかが変わっている。オーナーの承認を受ける");
}

export async function mainSubmit(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, deps: Partial<SubmitDeps> = {}): Promise<0 | 1 | 2> {
  const { repo = REPO, pack = packExtension, ...store } = deps;
  const approval = parseApproval(argv);
  if (approval === undefined) {
    (deps.err ?? console.error)("使い方: npm run extension:submit [-- --data-unchanged | --confirm <確認の値>]");
    return 2;
  }
  const sends = approval.dataUnchanged || approval.confirm !== undefined;
  return withStore(env, sends ? "write" : "read", store, async ({ status, upload, publish }, out) => {
    requireMain(repo);
    const current = await status();
    for (const line of statusLines(current)) out(line);
    const { publishedItemRevisionStatus: published, submittedItemRevisionStatus: submitted } = current;
    if (submitted?.state === "PENDING_REVIEW") throw new Stop("前の版が審査待ちである。終わるまで待つ");

    const { version, zip, history } = await pack();
    requireNewer(version, current);
    const sources = history();
    const base = (label: string, versions: string[]): Base => ({ label, versions, commit: commitOf(versions, sources) });
    // 公開されなかった版のために人が直した欄が、ダッシュボードに残っていることがあるので、その版とも比べる
    const comparison = compare(repo, version, sources, base("公開中の版", versionsOf(published)), submitted === undefined ? [] : [base("最後に提出した版", versionsOf(submitted))]);
    for (const line of comparison.report) out(line);
    requireApproval(approval, comparison);

    await upload(zip, version);
    out(`zip を差し替えた: ${version}`);
    if (comparison.fields.length > 0) {
      out("審査へは出していない。上の「ダッシュボードで直す欄」を人が直し、同じページで「Submit for review」を押す");
      return;
    }
    await publish();
    out(`審査へ出した: ${version}`);
    for (const line of statusLines(await status())) out(line);
  });
}

if (import.meta.main) process.exitCode = await mainSubmit(process.argv.slice(2), process.env);
