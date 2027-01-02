import type { FrameState, RouteClient, ScreenIo } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import type { Secret } from "../secret-parts.tsx";
import { LostShares } from "../secret-shares.tsx";
import { type ReadSpec, rowsOf as itemsOf, useScreenRead } from "./read.ts";
import { rowsOf } from "./settings-parts.tsx";

// 席を外す・プロジェクトを移す・アーカイブする前の確認（設定のページと、会話の設定の案のカード）に出す、シークレットの名前（docs/nd-factory/detail/secrets.md の「消す・移す・外れる」）

type Target = { op: "given_secrets.list"; item: { team_id: string; user_id: string } } | { op: "secrets.list"; item: { holder: "project"; project_id: string }; frame: FrameState };
// 渡し先と渡されたものの印は、secrets.list の行にだけある
type NameRow = Pick<Secret, "name" | "shared" | "received">;
type Props = { client: RouteClient<"R9"> | RouteClient<"R17"> | RouteClient<"R28">; io: ScreenIo; target: Target; returnTo: string; lead: MessageKey };

/** 当たる名前と案内。無ければ何も出さず、読めなければ、そのことを出す */
export function SecretNames({ client, io, target, returnTo, lead }: Props) {
  const { t } = useI18n();
  const spec: ReadSpec<"R9", NameRow[]> = {
    reads: [{ op: target.op, item: target.item, pages: "all" }],
    offline: "unreadable",
    returnTo,
    select: (parts) => itemsOf<NameRow>(parts[target.op]),
  };
  // given_secrets.list を渡すのは R9 だけで、secrets.list はどのルートの表にもある
  const rows = rowsOf(useScreenRead(spec, client as RouteClient<"R9">, io));
  if (rows === "loading") return <p className="nd-note">{t("common.loading")}</p>;
  if (rows.length === 0) return null;
  if (rows === "unread") {
    return (
      <p className="nd-note" data-part="secret-names-unread">
        {t("screens.secrets.namesUnread")}
      </p>
    );
  }
  return (
    <div data-part="secret-names">
      <p>{t(lead)}</p>
      <ul>
        {rows.map(({ name, shared, received }) => (
          <li key={name}>
            {name}
            {received === true ? <p className="nd-note">{t("screens.secrets.shares.received")}</p> : null}
            {target.op === "secrets.list" ? <LostShares shared={shared} frame={target.frame} /> : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
