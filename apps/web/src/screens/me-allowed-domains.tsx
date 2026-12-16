import { allowedDomainOf } from "@nd-factory/contracts/allowed-domain";
import { useContext, useEffect, useMemo, useState } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { reasonKey } from "../i18n/translate.ts";
import { Button } from "../ui/button.tsx";
import { AllowedDomainsContext } from "../ui/external-link.ts";
import { TextField } from "../ui/text-field.tsx";
import { checkFields, type FieldErrors, fieldErrorsOf } from "./shared/form.ts";
import { type ReadSpec, rowsOf, useScreenRead } from "./shared/read.ts";
import { useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// R14 の許可されたドメイン（#770）。登録したドメインのリンクは、確認せずに新しいタブで開く

type Domain = ListRow<"allowed_domains.list">;

const CREATE = "allowed_domains.create";

// onCount は、読めた数を設定の項目の行へ返す。読めていなければ null
type Props = { client: RouteClient<"R14">; io: ScreenIo; onCount?: (count: number | null) => void };

export function AllowedDomainList({ client, io, onCount }: Props) {
  const { t } = useI18n();
  const spec = useMemo(
    (): ReadSpec<"R14", Domain[]> => ({
      reads: [{ op: "allowed_domains.list", item: {}, pages: "all" }],
      offline: "unreadable",
      returnTo: "/me",
      select: (parts) => rowsOf<Domain>(parts["allowed_domains.list"]),
    }),
    [],
  );
  const read = useScreenRead(spec, client, io);
  const { reload: reloadLinks } = useContext(AllowedDomainsContext);
  // 拒まれた後と結果が分からないときも読み直すので、リンクの開き方もそこでそろえる
  const reload = () => {
    read.reload();
    reloadLinks();
  };
  const action = useSettingsAction(client, io, { returnTo: "/me", failed: "screens.me.failed", reload });
  const online = io.online();
  const [text, setText] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const domains = read.kind === "rows" || read.kind === "empty" ? read.value : null;
  const count = domains === null ? null : domains.length;
  useEffect(() => onCount?.(count), [count, onCount]);

  const add = () => {
    const values = { domain: allowedDomainOf(text) ?? text.trim() };
    const invalid = fieldErrorsOf(checkFields(CREATE, values));
    setErrors(invalid ?? {});
    if (invalid !== null) return;
    action.run(CREATE, values, { ids: {} }, "screens.me.domains.added", () => setText(""));
  };
  const remove = (domain: string) => action.run("allowed_domains.delete", undefined, { ids: { domain } }, "screens.me.domains.removed");

  let list;
  if (read.kind === "loading") list = <p className="nd-note">{t("common.loading")}</p>;
  else if (read.kind === "offline") list = <p className="nd-note">{t("state.offlineNotCached")}</p>;
  else if (domains === null) {
    list = (
      <div role="alert">
        <p>{t(reasonKey("unavailable"))}</p>
        <Button onClick={read.reload}>{t("common.retry")}</Button>
      </div>
    );
  } else if (domains.length === 0) list = <p className="nd-note">{t("screens.me.domains.empty")}</p>;
  else {
    list = (
      <ul className="nd-queue" aria-label={t("settings.me.domains")}>
        {domains.map(({ domain }) => (
          <li key={domain} data-domain={domain}>
            <code>{domain}</code>
            <Button needsConnection={!online} disabled={action.busy} aria-label={t("screens.me.domains.removeOf", { domain })} onClick={() => remove(domain)}>
              {t("screens.me.domains.remove")}
            </Button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <section data-part="allowed-domains">
      <p className="nd-note">{t("screens.me.domains.help")}</p>
      <ActionNotes action={action} online={online} />
      {list}
      <TextField label={t("fields.allowed_domains_create.domain.label")} value={text} onChange={setText} errorKey={errors["domain"]} />
      <p className="nd-note">{t("screens.me.domains.wildcard")}</p>
      <p>
        <Button needsConnection={!online} disabled={action.busy} onClick={add}>
          {t("screens.me.domains.add")}
        </Button>
      </p>
      <AskDialog action={action} />
    </section>
  );
}
