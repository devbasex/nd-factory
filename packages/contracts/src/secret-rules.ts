import { SECRET_VALUE_MAX_BYTES } from "./rows/secrets.ts";
import { secretShapeIn } from "./secret-shapes.ts";

// 登録できない名前と値の判定（docs/nd-factory/detail/secrets.md の「登録する操作」）。フロントからの登録と PC からの転送が同じものを使い、
// API と nd ランタイムが同じものを読む（docs/nd-factory/secret-transfer.md の「推す扱い」。Value 13）。フロントも読むので node: の組み込みを使わない

// 実行の動きを変える名前・nd-factory と NDF が使う名前・今のログインに勝つ名前。末尾の _ は、その頭を持つ名前のすべて
const RESERVED = [
  ...["PATH", "HOME", "SHELL", "USER", "ENV", "IFS", "BASH_ENV", "PROMPT_COMMAND", "TMPDIR", "LD_", "DYLD_", "GIT_", "XDG_", "DOCKER_HOST"],
  ...["NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "PYTHONSTARTUP", "RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS", "_JAVA_OPTIONS"],
  ...["ND_", "NDF_"],
  ...["GH_", "GITHUB_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "CLAUDE_", "ANTHROPIC_"],
];
const AWS_KEYS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"];

// Google Cloud のサービスアカウントのキーと、AWS の資格情報のファイル
const CLOUD_KEY_CONTENT = /"type"\s*:\s*"service_account"|^\s*aws_secret_access_key\s*=/im;

export type NameRefusal = "name_not_allowed" | "cloud_key_not_allowed";
export type ValueRefusal = "value_too_long" | "cloud_key_not_allowed";

export function nameRefusal(name: string): NameRefusal | null {
  if (AWS_KEYS.includes(name)) return "cloud_key_not_allowed";
  return RESERVED.some((reserved) => (reserved.endsWith("_") ? name.startsWith(reserved) : name === reserved)) ? "name_not_allowed" : null;
}

/** 値の UTF-8 のバイト数 */
export const secretValueBytes = (value: string): number => new TextEncoder().encode(value).byteLength;

export function valueRefusal(value: string): ValueRefusal | null {
  if (secretValueBytes(value) > SECRET_VALUE_MAX_BYTES) return "value_too_long";
  return CLOUD_KEY_CONTENT.test(value) ? "cloud_key_not_allowed" : null;
}

/** 用途は一覧と AI に平文で渡るので、値を貼った間違いを止める。当たった文字は返さない */
export const descriptionRefusal = (description: string | null | undefined): "description_looks_secret" | null =>
  typeof description === "string" && secretShapeIn(description) !== null ? "description_looks_secret" : null;
