import { useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { StatusBadge, type StatusBadgeProps } from "../ui/status-badge.tsx";
import { CapacityNote } from "./shared/capacity-note.tsx";
import { isReadFailed, type ReadSpec, rowsOf, useScreenRead, valueOf } from "./shared/read.ts";
import { type DoneNote, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// コネクタのツールの名前と説明を本人が見て、認める所（docs/nd-factory/connector-connections.md の「道具を認める操作」）。
// 確認を省くかは、自分で足したコネクタだけが選べる。用意した種類では、宣言が決める

type Tool = ListRow<"connection_tools.list">;

const RETURN_TO = "/me";
// 1 回に認められる数（操作の上限）
const ACCEPT_MAX = 100;

const STATES: Readonly<Record<Tool["status"], StatusBadgeProps>> = {
  new: { tone: "neutral", labelKey: "screens.connectors.tools.states.new" },
  accepted: { tone: "done", labelKey: "screens.connectors.tools.states.accepted" },
  changed: { tone: "stopped", labelKey: "screens.connectors.tools.states.changed" },
};

type Props = { client: RouteClient<"R14">; io: ScreenIo; connectionId: string; name: string; isCustom: boolean };

/** 自分で足したコネクタは、見て認めるまで使えないので、初めから開く */
export function ConnectorTools({ name, ...props }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(props.isCustom);
  return (
    <section aria-label={`${name} ${t("screens.connectors.tools.title")}`} data-part="tools">
      <Button aria-expanded={open} onClick={() => setOpen(!open)}>
        {t("screens.connectors.tools.check")}
      </Button>
      {open ? <ToolList {...props} /> : null}
    </section>
  );
}

function ToolList({ client, io, connectionId, isCustom }: Omit<Props, "name">) {
  const { t } = useI18n();
  const online = io.online();
  const spec = useMemo(
    (): ReadSpec<"R14", Tool[]> => ({
      reads: [{ op: "connection_tools.list", item: { connection_id: connectionId }, pages: "all" }],
      offline: "unreadable",
      returnTo: RETURN_TO,
      select: (parts) => rowsOf<Tool>(parts["connection_tools.list"]),
    }),
    [connectionId],
  );
  const read = useScreenRead(spec, client, io);
  const action = useSettingsAction(client, io, {
    returnTo: RETURN_TO,
    failed: "screens.connectors.failed",
    rejectedKey: (_status, reason): MessageKey => (reason === "state_mismatch" ? "screens.connectors.tools.mismatch" : reasonKey(reason)),
  });
  // まだ認めていないツールの、確認を省く選択。説明が変わったら引き継がないよう、見せた説明の印（digest）で持つ
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());

  const tools = valueOf(read);
  const waiting = tools?.filter(({ status }) => status !== "accepted") ?? [];
  const busy = action.busy || read.reloading;
  const send = (chosen: readonly Tool[], isSkipped: (tool: Tool) => boolean, done: DoneNote) => {
    const accepted = chosen.map((tool) => ({ name: tool.name, digest: tool.digest, ...(isCustom ? { skip_confirmation: isSkipped(tool) } : {}) }));
    action.run("connection_tools.accept", { tools: accepted }, { ids: { connection_id: connectionId } }, done);
  };
  const accept = (chosen: readonly Tool[]) => send(chosen, ({ digest }) => skipped.has(digest), "screens.connectors.tools.accepted");
  const chooseSkip = (tool: Tool, skip: boolean) => {
    if (tool.status === "accepted") return send([tool], () => skip, { key: skip ? "screens.connectors.tools.skipOn" : "screens.connectors.tools.skipOff", params: { name: tool.name } });
    setSkipped((now) => new Set(skip ? [...now, tool.digest] : [...now].filter((digest) => digest !== tool.digest)));
  };
  const skipOf = ({ status, skip_confirmation, digest }: Tool): boolean => (status === "accepted" ? skip_confirmation : skipped.has(digest));

  return (
    <>
      <AskDialog action={action} />
      {read.kind === "loading" ? <p role="status">{t("common.loading")}</p> : null}
      {read.kind === "offline" ? <p role="status">{t("common.needsConnection")}</p> : null}
      {isReadFailed(read, online) ? (
        <div role="alert" data-part="tools-unread">
          <p>{t(read.kind === "error" && read.reason !== undefined ? reasonKey(read.reason) : "screens.connectors.tools.unread")}</p>
          {read.kind === "error" && read.capacity !== undefined ? <CapacityNote capacity={read.capacity} /> : null}
          <Button needsConnection={!online} onClick={read.reload}>
            {t("screens.plugins.readAgain")}
          </Button>
        </div>
      ) : null}
      {tools?.length === 0 ? <p>{t("screens.connectors.tools.none")}</p> : null}
      {tools === null || tools.length === 0 ? null : (
        <>
          <p className="nd-note">{t("screens.connectors.tools.note")}</p>
          {isCustom ? <p className="nd-note">{t("screens.connectors.tools.skipNote")}</p> : null}
          <ul className="nd-plugin-rows">
            {tools.map((tool) => (
              <ToolRow key={tool.name} {...{ tool, online, busy }} skip={isCustom ? skipOf(tool) : null} onSkip={(skip) => chooseSkip(tool, skip)} onAccept={() => accept([tool])} />
            ))}
          </ul>
          {waiting.length < 2 ? null : (
            <Button needsConnection={!online} busy={busy} onClick={() => accept(waiting.slice(0, ACCEPT_MAX))}>
              {t("screens.connectors.tools.acceptAll", { count: Math.min(waiting.length, ACCEPT_MAX) })}
            </Button>
          )}
        </>
      )}
      <ActionNotes action={action} online={online} part="tools-note" />
    </>
  );
}

type RowProps = {
  tool: Tool;
  // 確認を省くか。選べない種類では null
  skip: boolean | null;
  online: boolean;
  busy: boolean;
  onSkip: (skip: boolean) => void;
  onAccept: () => void;
};

function ToolRow({ tool: { name, description, input_schema_json, status }, skip, online, busy, onSkip, onAccept }: RowProps) {
  const { t } = useI18n();
  return (
    <li data-tool={name}>
      <div className="nd-plugin-offer">
        <div>
          <strong>{name}</strong> <StatusBadge {...STATES[status]} />
          <p data-part="description">{description}</p>
          <details>
            <summary>{t("screens.connectors.tools.input")}</summary>
            <pre className="nd-tool-input">{JSON.stringify(JSON.parse(input_schema_json), null, 2)}</pre>
          </details>
          {skip === null ? null : (
            <label className="nd-tool-skip">
              <input type="checkbox" aria-label={t("screens.connectors.tools.skipOf", { name })} checked={skip} disabled={!online || busy} onChange={() => onSkip(!skip)} />
              {t("screens.connectors.tools.skip")}
            </label>
          )}
        </div>
        {status === "accepted" ? null : (
          <Button variant="primary" aria-label={t("screens.connectors.tools.acceptOf", { name })} needsConnection={!online} busy={busy} onClick={onAccept}>
            {t("screens.connectors.tools.accept")}
          </Button>
        )}
      </div>
    </li>
  );
}
