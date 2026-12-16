import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// セッションのコンテナのイメージの中身（docs/nd-factory/detail/machines.md の「イメージ」）。
// 土台（版の決まった道具）と、その上に重ねる層（Claude Code・Codex・Kiro・NDF・コンテナの中の手順）の 2 段で、どちらもタグに中身の要約値を入れる

/** イメージの組み立てに使うファイル（`session/` と、会話ログの置き場を用意する手順）。束ねるときに文字列として埋める */
const SESSION_FILES = {
  "base.Dockerfile": "session/base.Dockerfile",
  Dockerfile: "session/Dockerfile",
  "session.sh": "session/session.sh",
  "tmux.conf": "session/tmux.conf",
  "nd-relay-container-setup.sh": "../../packages/contracts/data/nd-relay-container-setup.sh",
} as const;
export type SessionFiles = Readonly<Record<keyof typeof SESSION_FILES, string>>;

/** 重ねる CLI の版（Kiro は、配布元の CPU ごとの SHA-256 も）と、NDF のコミット（devbasex/ai-plugins の 12.2.9。公開リポジトリのキューを、書き込み権限のある人の Issue に限る最初の版） */
export const SESSION_VERSIONS = {
  CODEX_VERSION: "0.177.4",
  KIRO_CLI_VERSION: "3.10.2",
  KIRO_CLI_SHA256_AARCH64: "a99ef298b52e80cb8f2288577d3642f110da8e6784e8cffea361a3639567c415",
  KIRO_CLI_SHA256_X86_64: "8fb3e47487a28f3ce75dfeca3e60ecac1c877ed8cc75363b91dab6acd83bdf38",
  CLAUDE_CODE_VERSION: "2.1.346",
  NDF_COMMIT: "6d365aae13f295469c0e45b21a9a9a9bc6e8f5ef",
} as const;
/** Docker のサイドカー（特権の無い Docker） */
export const SIDECAR_IMAGE = "docker:29-dind-rootless@sha256:050be9f76fef6484506bdafa3ff56fe4632d37dbc0c6ae961cf85be06a89da1a";
/** 収集コンテナ（docs/operations/nd-runtime-setup.md の 2.1 と同じもの） */
export const COLLECTOR_IMAGE = "node:24-alpine";

declare const __ND_SESSION_FILES__: SessionFiles | undefined;

export async function readSessionFiles(): Promise<SessionFiles> {
  if (typeof __ND_SESSION_FILES__ === "object") return __ND_SESSION_FILES__;
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  return Object.fromEntries(await Promise.all(Object.entries(SESSION_FILES).map(async ([name, path]) => [name, await readFile(join(root, path), "utf8")]))) as SessionFiles;
}

/** 土台と層のタグ。`runtime` は、コンテナの中の hook が使う配布物 */
export function sessionImageTags(files: SessionFiles, runtime: Uint8Array): { base: string; session: string } {
  const digest = (parts: readonly (string | Uint8Array)[]): string => {
    const hash = createHash("sha256");
    for (const part of parts) hash.update(part).update("\0");
    return hash.digest("hex").slice(0, 12);
  };
  const base = `nd-session-base:${digest([files["base.Dockerfile"]])}`;
  return { base, session: `nd-session:${digest([base, files.Dockerfile, files["session.sh"], files["tmux.conf"], files["nd-relay-container-setup.sh"], ...Object.values(SESSION_VERSIONS), runtime])}` };
}
