import { allowableHostOf } from "@nd-factory/contracts/allowed-domain";
import type { Kind } from "./me-ndf-auths.tsx";

// NDF の認証で許可を出す、外のサービスの決まった行き先（fewer-actions.md の「判断が分かれるもの」）。
// PC が送った URL のホストが、その種類の一覧と完全に一致するときだけ、外のリンクの確認を省く。
// 下位のドメインと、前後に文字の付いたホストは一致させない。一覧に無ければ、今と同じく確認を出す

const SITES: Readonly<Record<Kind, readonly string[]>> = {
  // gh auth login --web のデバイスの形
  github: ["github.com"],
  // ndf relay account add が出す、Claude アカウントの認可の URL
  claude: ["claude.ai", "claude.com", "platform.claude.com", "console.anthropic.com"],
  // codex login --device-auth
  codex: ["auth.openai.com"],
  // kiro-cli login --use-device-flow（AWS Builder ID）。組織の IAM Identity Center は組織ごとにホストが違うので、確認を出す
  kiro: ["view.awsapps.com"],
};

/** 確認を省いてよい、NDF の認証の許可の行き先の URL か。https でない・ポートかユーザー名がある URL は一致させない */
export function isNdfAuthSite(kind: Kind, href: string): boolean {
  const host = allowableHostOf(href);
  return host !== null && SITES[kind].includes(host);
}
