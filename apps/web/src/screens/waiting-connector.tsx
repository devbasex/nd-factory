import { CONNECTORS, connectorToolOf } from "@nd-factory/contracts/connectors";
import { type ReactNode, useContext, useMemo } from "react";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { formatElapsed } from "../i18n/format.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { DetailList } from "../ui/detail-list.tsx";
import { ErrorNotice } from "../ui/error-notice.tsx";
import { TimeText } from "../ui/time-text.tsx";
import { SessionFeedContext } from "./local/session-feed.ts";
import { groupNameOf } from "./shared/account-groups.ts";
import { type ReadSpec, useScreenRead, valueOf } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";
import { AnswerProject } from "./shared/shown-project.tsx";

// 「承認待ち・問い合わせ」で選んだ、コネクタの書き込みの確認（docs/nd-factory/connectors.md の「書き込みの確認」）。
// 相手へ送る値を 1 つも省かずに出し、読めるまでは答えさせない

export type Confirmation = ListRow<"connector_confirmations.list">;
type Detail = OneItem<"connector_confirmations.get">;

/** 確認に出す名前。自分で足したコネクタは、送る先のホストを出す。宣言から外れた種類と道具は、ID のまま出す */
export function confirmationNames({ connector: id, tool: name, host }: Pick<Confirmation, "connector" | "tool" | "host">, locale: "ja" | "en") {
  const connector = CONNECTORS.find((one) => one.id === id);
  const tool = connector === undefined ? null : connectorToolOf(connector, name);
  return { service: host ?? connector?.name[locale] ?? id, operation: tool?.label[locale] ?? name, target: tool?.target };
}

// これより深い入れ子は、JSON の文字のまま出す
const NESTED_MAX = 6;

/** 渡す値。文字は改行のまま、入れ子は項目の名前を付けて字下げして出す */
function ValueView({ value, depth = 0 }: { value: unknown; depth?: number }): ReactNode {
  if (typeof value === "string") return <p className="nd-plain">{value}</p>;
  if (value === null || typeof value !== "object" || Object.keys(value).length === 0 || depth >= NESTED_MAX) return <pre className="nd-plain">{JSON.stringify(value, null, 2)}</pre>;
  if (Array.isArray(value)) {
    return (
      <ol>
        {value.map((one, i) => (
          <li key={i}>
            <ValueView value={one} depth={depth + 1} />
          </li>
        ))}
      </ol>
    );
  }
  return (
    <dl>
      {Object.entries(value).map(([name, one]) => (
        <div key={name}>
          <dt>{name}</dt>
          <dd>
            <ValueView value={one} depth={depth + 1} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

const REJECTED: Readonly<Partial<Record<string, MessageKey>>> = { state_mismatch: "screens.approvals.connector.late", not_found: "screens.approvals.connector.late" };
const rejectedKey = (_status: number, reason: string): MessageKey => REJECTED[reason] ?? reasonKey(reason);

type Props = { client: RouteClient<"R16">; io: ScreenIo; confirmation: Confirmation; session: string | null; onAnswered: (message: MessageKey) => void };

export function ConnectorWaiting({ client, io, confirmation, session, onAnswered }: Props) {
  const { t, locale, timeZone } = useI18n();
  const { accountGroups } = useContext(SessionFeedContext);
  const { confirmation_id, account_group, expires_at, host } = confirmation;
  // 前の版の API の応答には host が無い
  const isCustom = typeof host === "string";
  const spec = useMemo(
    (): ReadSpec<"R16", Detail | null> => ({
      reads: [{ op: "connector_confirmations.get", item: { confirmation_id } }],
      offline: "unreadable",
      returnTo: "/approvals",
      select: (parts) => (parts["connector_confirmations.get"] as Detail | undefined) ?? null,
    }),
    [confirmation_id],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, { returnTo: "/approvals", failed: "screens.approvals.connector.failed", rejectedKey });
  const online = io.online();
  const detail = valueOf(read);
  const { service, operation, target } = confirmationNames(confirmation, locale);
  const group = account_group === "any" ? t("screens.accountGroups.any") : groupNameOf(accountGroups, account_group, t);
  const answer = (value: "approve" | "decline", message: MessageKey) => action.run("connector_confirmations.answer", { answer: value }, { ids: { confirmation_id } }, message, () => onAnswered(message));

  const args = detail === null ? null : (JSON.parse(detail.arguments_json) as Record<string, unknown>);
  // 自分で足したコネクタは、どの項目が宛先かを宣言に持たない。送る値をすべて中身に出す
  const { [target ?? ""]: place, ...rest } = args ?? {};
  return (
    <>
      <DetailList
        items={[
          { name: t(isCustom ? "screens.approvals.connector.host" : "screens.approvals.connector.service"), value: service },
          { name: t("screens.approvals.connector.operation"), value: operation === confirmation.tool ? operation : `${operation} (${confirmation.tool})` },
          ...(group === null ? [] : [{ name: t("screens.accountGroups.select"), value: group }]),
          ...(session === null ? [] : [{ name: t("screens.approvals.detail.session"), value: session }]),
          {
            name: t("screens.approvals.detail.expires"),
            value: (
              <>
                <TimeText iso={expires_at} mode="absolute" />{" "}
                <span className="nd-note">{t("screens.approvals.detail.left", { time: formatElapsed(new Date(io.clock.epochMs()).toISOString(), Date.parse(expires_at), { locale, timeZone }) })}</span>
              </>
            ),
          },
        ]}
      />
      {args === null ? (
        <Unread kind={read.kind} onRetry={read.reload} />
      ) : (
        <>
          {isCustom ? null : (
            <section className="nd-confirm-values" data-part="target">
              <h3>{t("screens.approvals.connector.target")}</h3>
              {place === undefined ? <p className="nd-note">{t("screens.approvals.connector.noTarget")}</p> : <ValueView value={place} />}
            </section>
          )}
          <section className="nd-confirm-values" data-part="contents">
            <h3>{t("screens.approvals.connector.contents")}</h3>
            <ValueView value={isCustom ? args : rest} />
          </section>
          <p className="nd-note">{t("screens.approvals.connector.care", { name: service })}</p>
          <div className="nd-answer-bar">
            <AnswerProject />
            <Button variant="primary" needsConnection={!online} busy={action.busy} onClick={() => answer("approve", "screens.approvals.notes.connectorApproved")}>
              {t("screens.approvals.connector.approve")}
            </Button>
            <Button needsConnection={!online} busy={action.busy} onClick={() => answer("decline", "screens.approvals.notes.connectorDeclined")}>
              {t("screens.approvals.connector.decline")}
            </Button>
          </div>
        </>
      )}
      <ActionNotes action={action} online={online} />
      <AskDialog action={action} />
    </>
  );
}

// 送る値を読めていない間に出すもの。期限が過ぎたか接続が無くなった確認は、読めない
function Unread({ kind, onRetry }: { kind: ReturnType<typeof useScreenRead>["kind"]; onRetry: () => void }) {
  const { t } = useI18n();
  if (kind === "error") return <ErrorNotice code="unavailable" onRetry={onRetry} />;
  return <p className="nd-note">{t(kind === "loading" ? "common.loading" : kind === "offline" ? "screens.approvals.connector.offline" : "screens.approvals.connector.late")}</p>;
}
