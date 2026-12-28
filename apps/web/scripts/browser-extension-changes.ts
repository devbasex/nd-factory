import type { SourceHistory } from "@nd-factory/contracts/git-version";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// 提出する版と、ストアにある版の違い（docs/nd-factory/browser-extension-submission.md の「承認が要る版の見分け方」）

const PUBLIC = "apps/browser-extension/public";
const STORE_DOCS = "docs/operations/browser-extension-store";
const LISTING = `${STORE_DOCS}/listing.md`;
const ICON = `${PUBLIC}/icon-128.png`;
const PRIVACY = "docs/nd-factory/browser-extension-privacy.md";
const PERMISSIONS = ["permissions", "optional_permissions", "host_permissions", "optional_host_permissions", "content_scripts", "externally_connectable"] as const;

type Manifest = { name?: string; description?: string; default_locale?: string; content_scripts?: { matches?: string[] }[] } & Partial<Record<(typeof PERMISSIONS)[number], unknown>>;
type Messages = Partial<Record<"name" | "description", { message?: string }>>;

/** `commit` が undefined なら、コミットを 1 つに決められない */
export type Base = { readonly label: string; readonly versions: readonly string[]; readonly commit: string | undefined };
type Change = { readonly text: string; /** 人がダッシュボードで直すか、見る欄 */ readonly fields: readonly string[] };

export const git = (repo: string, ...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const lines = (text: string): string[] => text.split("\0").filter((line) => line !== "");

/** ストアにある版のもとのコミット。バージョンの初めの 3 つの数で引く */
export function commitOf(versions: readonly string[], { commits }: SourceHistory): string | undefined {
  const [version, ...others] = versions;
  if (version === undefined || others.length > 0) return undefined;
  const source = version.split(".").slice(0, 3).join(".");
  const found = new Set(commits.filter((one) => one.version === source).map(({ commit }) => commit));
  return found.size === 1 ? [...found][0] : undefined;
}

/** 比べるものの名前から中身への対応。権限と名前は値、文と図は中身の要約 */
type Snapshot = { permissions: Map<string, string>; names: Map<string, string>; files: Map<string, string> };

function snapshot(repo: string, commit: string): Snapshot {
  const json = (path: string) => JSON.parse(git(repo, "show", `${commit}:${path}`)) as unknown;
  const manifest = json(`${PUBLIC}/manifest.json`) as Manifest;
  const permissions = new Map<string, string>();
  for (const key of PERMISSIONS) {
    const value = key === "content_scripts" ? manifest[key]?.flatMap(({ matches }) => matches ?? []) : manifest[key];
    if (value !== undefined) permissions.set(key, JSON.stringify(Array.isArray(value) ? [...value].sort() : value));
  }
  const names = new Map([["manifest.json", JSON.stringify([manifest.name, manifest.description, manifest.default_locale])]]);
  for (const path of lines(git(repo, "ls-tree", "-r", "-z", "--name-only", commit, "--", `${PUBLIC}/_locales`))) {
    const { name, description } = json(path) as Messages;
    names.set(path.slice(PUBLIC.length + 1), JSON.stringify([name?.message, description?.message]));
  }
  const files = new Map(
    lines(git(repo, "ls-tree", "-r", "-z", commit, "--", STORE_DOCS, ICON, PRIVACY)).map((line) => {
      const [entry = "", path = ""] = line.split("\t");
      return [path, entry.split(" ")[2] ?? ""];
    }),
  );
  return { permissions, names, files };
}

/** 見出しごとの文。見出しは「Privacy practices › 権限の理由」の形にする */
function sections(text: string): Map<string, string> {
  const found = new Map<string, string>();
  const path: string[] = [];
  for (const line of text.split("\n")) {
    const heading = /^(#{2,6}) (.+)$/.exec(line);
    if (heading) path.splice(heading[1]!.length - 2, Infinity, heading[2]!);
    const key = path.filter(Boolean).join(" › ");
    found.set(key, `${found.get(key) ?? ""}${line}\n`);
  }
  return found;
}

const changedKeys = (before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>): string[] =>
  [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));

function fieldsOfFile(repo: string, base: string, path: string, inBoth: boolean): string[] {
  if (path === PRIVACY) return ["Privacy practices › Data usage（変わったプライバシーの方針に合うかを見る）"];
  if (path === ICON) return ["Store listing › ショップ アイコン"];
  if (path !== LISTING) return [`Store listing › 図（${path.slice(STORE_DOCS.length + 1)}）`];
  const read = (commit: string) => sections(git(repo, "show", `${commit}:${LISTING}`));
  const headings = inBoth ? changedKeys(read(base), read("HEAD")).filter((key) => key !== "") : [];
  return headings.length > 0 ? headings : [`${LISTING} の全部の欄`];
}

function changesFrom(repo: string, base: string, before: Snapshot, after: Snapshot): Change[] {
  const values = (key: string, from: Map<string, string>, to: Map<string, string>) => `${key}: ${from.get(key) ?? "無し"} → ${to.get(key) ?? "無し"}`;
  return [
    ...changedKeys(before.permissions, after.permissions).map((key) => ({ text: `権限 ${values(key, before.permissions, after.permissions)}`, fields: [`Privacy practices › 権限の理由（${key}）`] })),
    // 名前と短い説明は zip から入るので、直す欄が無い
    ...changedKeys(before.names, after.names).map((key) => ({ text: `名前と短い説明 ${values(key, before.names, after.names)}`, fields: [] })),
    ...changedKeys(before.files, after.files).map((path) => ({ text: `文と図 ${path}`, fields: fieldsOfFile(repo, base, path, before.files.has(path) && after.files.has(path)) })),
  ];
}

export type Comparison = {
  /** 比べる版のどれとも、権限・文・図が同じ */
  readonly same: boolean;
  /** 比べる版のコミットを、すべて決められた */
  readonly decided: boolean;
  readonly fields: readonly string[];
  /** 承認した中身と同じかを見る値 */
  readonly confirmation: string;
  readonly report: readonly string[];
};

/** HEAD から作った `version` を、`published`（公開中の版）と `others`（最後に提出した版）に比べる */
export function compare(repo: string, version: string, history: SourceHistory, published: Base, others: readonly Base[]): Comparison {
  const head = snapshot(repo, "HEAD");
  const compared = [published, ...others].map((base) => {
    const before = base.commit === undefined ? undefined : snapshot(repo, base.commit);
    return { base, before, changes: before && changesFrom(repo, base.commit!, before, head) };
  });
  const decided = compared.every(({ changes }) => changes !== undefined);
  const changes = compared.flatMap((one) => one.changes ?? []);
  const fields = decided ? [...new Set(changes.flatMap((change) => change.fields))] : ["比べる版が決まらないので、すべての欄"];
  const contents = ({ permissions, names, files }: Snapshot) => [[...permissions], [...names], [...files]];
  const confirmation = createHash("sha256")
    .update(JSON.stringify([version, contents(head), compared.map(({ base, before }) => [base.label, base.versions, before && contents(before)])]))
    .digest("hex")
    .slice(0, 16);
  return {
    same: decided && changes.length === 0,
    decided,
    fields,
    confirmation,
    report: [
      `出す版: ${version}`,
      ...compared.flatMap(({ base, changes }) => {
        const name = `${base.label}: ${base.versions.join("・") || "無し"}`;
        if (changes === undefined) return [`${name}（もとのコミットを 1 つに決められないので、比べられない）`];
        return [`${name}（${base.commit}）と違う権限・文・図: ${changes.length === 0 ? "無し" : ""}`, ...changes.map(({ text }) => `  ${text}`)];
      }),
      ...sourceReport(repo, history, published),
      `ダッシュボードで直す欄: ${fields.length === 0 ? "無し" : ""}`,
      ...fields.map((field) => `  ${field}`),
      `確認の値: ${confirmation}`,
    ],
  };
}

/** 集めるデータが変わったかを AI が読むための、公開中の版から変わったコードと依存 */
function sourceReport(repo: string, { paths, lockPattern }: SourceHistory, { commit }: Base): string[] {
  if (commit === undefined) return [];
  const changed = [
    // 消えたファイルは今の束ねた元の一覧に無いので、拡張機能の src の全部も見る
    ...lines(git(repo, "diff", "--name-only", "--no-renames", "-z", commit, "HEAD", "--", ...paths, "apps/browser-extension/src")),
    ...lines(git(repo, "diff", "--name-only", "-z", `-G${lockPattern}`, commit, "HEAD", "--", "package-lock.json")),
  ];
  return [`公開中の版から変わったファイル（中身は git diff ${commit} HEAD -- <ファイル> で読む）: ${changed.length === 0 ? "無し" : ""}`, ...changed.map((path) => `  ${path}`)];
}
