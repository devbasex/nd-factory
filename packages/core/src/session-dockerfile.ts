import { Copy, DockerfileParser, From, Onbuild, Run } from "dockerfile-ast";
import { SESSION_DOCKERFILE_MAX_BYTES } from "@nd-factory/contracts/rows/local";
import { secretShapeIn } from "./redact.ts";

// プロジェクトの Dockerfile（主リポジトリの .ndf/session.Dockerfile）の守りの検査（docs/nd-factory/detail/session-images.md の「守り」）。
// nd ランタイムが組み立ての前に、フロントが保存の前に、コンテナの中の AI が Pull Request の前に、同じ検査を打つ。
// Dockerfile は広く使われる構文の部品（dockerfile-ast。VS Code の Dockerfile の言語サーバーが使う）で読み、正規表現で自前に読まない
// フロントでも動くよう node: の組み込みを読まない（決定 6）

/** プロジェクトの Dockerfile の、主リポジトリの中の場所 */
export const SESSION_DOCKERFILE_PATH = ".ndf/session.Dockerfile";
/** 共通のイメージのタグを受ける組み立ての引数。組み立ての引数はこれだけで、利用者が足す口は作らない */
export const SESSION_IMAGE_ARG = "ND_SESSION_IMAGE";
/** プロジェクトの Dockerfile の大きさの上限（バイト。UTF-8）。正本は形（packages/contracts） */
export { SESSION_DOCKERFILE_MAX_BYTES };

/**
 * 外れた決まり。from は段の FROM が共通のイメージか前の段の名前でない、copy_from と mount_from は `COPY --from` と `RUN --mount` の from が前の段の名前でない、
 * syntax は `# syntax=` の指示（任意の組み立て器のイメージを取ることになる）、onbuild は ONBUILD（仕上げの段で、検査の外の手順として動く）、secret は秘密の形に当たる中身、too_large は大きさの上限を超えた
 */
export type SessionDockerfileRule = "from" | "copy_from" | "mount_from" | "syntax" | "onbuild" | "secret" | "too_large";
/** 外れた決まりと、その行（1 から数える） */
export type SessionDockerfileViolation = { readonly rule: SessionDockerfileRule; readonly line: number };

const COMMON_IMAGES = new Set([`\${${SESSION_IMAGE_ARG}}`, `$${SESSION_IMAGE_ARG}`]);

/** `RUN --mount` の from の値（あれば） */
function mountFroms(flagValue: string | null): string[] {
  return (flagValue ?? "").split(",").flatMap((option) => {
    const [name, value] = option.split("=");
    return name?.trim() === "from" && value !== undefined ? [value.trim()] : [];
  });
}

/** プロジェクトの Dockerfile が守りの決まりに外れた所。行の順に並べ、外れが無ければ空 */
export function sessionDockerfileViolations(text: string): SessionDockerfileViolation[] {
  if (new TextEncoder().encode(text).length > SESSION_DOCKERFILE_MAX_BYTES) return [{ rule: "too_large", line: 1 }];
  const found: SessionDockerfileViolation[] = [];
  const dockerfile = DockerfileParser.parse(text);
  for (const directive of dockerfile.getDirectives()) {
    if (directive.getName()?.toLowerCase() === "syntax") found.push({ rule: "syntax", line: directive.getRange().start.line + 1 });
  }
  // 段の名前は、その段より後でだけ使える
  const stages = new Set<string>();
  const isStage = (name: string): boolean => stages.has(name.toLowerCase());
  for (const instruction of dockerfile.getInstructions()) {
    const line = instruction.getRange().start.line + 1;
    if (instruction instanceof From) {
      const image = instruction.getImage() ?? "";
      if (!COMMON_IMAGES.has(image) && !isStage(image)) found.push({ rule: "from", line });
      const stage = instruction.getBuildStage();
      if (stage !== null) stages.add(stage.toLowerCase());
    } else if (instruction instanceof Copy) {
      const from = instruction.getFromFlag();
      if (from !== null && !isStage(from.getValue() ?? "")) found.push({ rule: "copy_from", line });
    } else if (instruction instanceof Run) {
      const froms = instruction.getFlags().filter((f) => f.getName() === "mount").flatMap((f) => mountFroms(f.getValue()));
      if (froms.some((name) => !isStage(name))) found.push({ rule: "mount_from", line });
    } else if (instruction instanceof Onbuild) {
      found.push({ rule: "onbuild", line });
    }
  }
  const secret = secretShapeIn(text);
  if (secret !== null) found.push({ rule: "secret", line: secret.line });
  return found.sort((a, b) => a.line - b.line);
}
