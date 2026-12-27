import { use } from "react";
import { FeatureFlagsContext } from "../../app/feature-flags.ts";
import type { ListRow } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { StatusBadge } from "../../ui/status-badge.tsx";

type Mark = NonNullable<ListRow<"audit_records.list">["developer_mode"]>;
const MARK_KEYS: Record<Mark, MessageKey> = {
  agent: "local.browser.developer.agent",
  connected: "local.browser.developer.connected",
};

/**
 * 監査ログと承認の履歴に付く、手元の Chrome の開発者モードの印（docs/nd-factory/local-browser.md の「記録の残り方」）。
 * API は操作した本人にだけ印を返す。フィーチャートグル local_browser が Off の間は出さない
 */
export function DeveloperMark({ mark }: { mark: Mark | null }) {
  const isOn = use(FeatureFlagsContext).get("local_browser") === true;
  return mark === null || !isOn ? null : <StatusBadge tone="neutral" labelKey={MARK_KEYS[mark]} />;
}
