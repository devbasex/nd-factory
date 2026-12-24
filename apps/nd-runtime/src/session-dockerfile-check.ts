import { readFile } from "node:fs/promises";
import { SESSION_DOCKERFILE_PATH, type SessionDockerfileRule, sessionDockerfileViolations } from "@nd-factory/core/session-dockerfile";
import type { Io } from "./io.ts";

// プロジェクトの Dockerfile の守りの検査を、コンテナの中の AI が Pull Request の前に打つ口（docs/nd-factory/detail/project-images.md の「編集のしかた」）。
// nd ランタイムが組み立ての前に掛ける検査と同じもの

const EXIT_FAILURE = 1;

/** 外れた決まりの、AI と人が読む説明 */
const RULE_TEXT: Readonly<Record<SessionDockerfileRule, string>> = {
  from: "FROM は ${ND_SESSION_IMAGE}（共通のイメージ）か、前の段の名前に限ります",
  copy_from: "COPY --from は前の段の名前に限ります",
  mount_from: "RUN --mount の from は前の段の名前に限ります",
  syntax: "# syntax= の指示は使えません",
  onbuild: "ONBUILD は使えません",
  secret: "秘密の値の形に当たる中身があります。秘密の値は Dockerfile に書かず、セッションのシークレットで渡します",
  too_large: "大きさの上限を超えています",
};

/** `path`（省くと今のフォルダの .ndf/session.Dockerfile）を検査し、外れた行と決まりを出す。外れがあれば 1 */
export async function sessionDockerfileCommand(path: string | undefined, io: Pick<Io, "out" | "err">): Promise<number> {
  const file = path ?? SESSION_DOCKERFILE_PATH;
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    io.err(`${file} を読めません`);
    return EXIT_FAILURE;
  }
  const found = sessionDockerfileViolations(text);
  for (const { line, rule } of found) io.out(`${file}:${line}: ${RULE_TEXT[rule]}`);
  if (found.length === 0) io.out(`${file}: 守りの検査に通りました`);
  return found.length === 0 ? 0 : EXIT_FAILURE;
}
