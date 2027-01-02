import { type Naming, installationPrefixes } from "./naming.ts";

// ログの保持の期間（日）。どのロググループも同じにする（docs/nd-factory/detail/data-retention.md の「ほかの置き場」）
export const LOG_RETENTION_DAYS = 30;

// 関数と CodeBuild が動いたときに AWS が自動で作るロググループの、この設置の名前の頭。
// スタックがログの行き先を定める前の版が残したもので、期限が無い。設置のコマンドが期限を付ける
export function autoLogGroupPrefixes(s: Naming): string[] {
  const { resource } = installationPrefixes(s);
  return ["/aws/lambda/", "/aws/codebuild/"].map((service) => `${service}${resource}-`);
}
