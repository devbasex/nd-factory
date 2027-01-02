import { pluginPath } from "@nd-factory/contracts/plugins";
import { githubRepo } from "@nd-factory/contracts/values";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import type { MessageKey } from "../i18n/translate.ts";
import { pluginsPath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { Menu, MenuGroup, MenuItem } from "../ui/menu.tsx";
import { TextField } from "../ui/text-field.tsx";
import { ConnectorNotes, type Connectors, URL_FORM } from "./me-connectors.tsx";
import { placeText, PluginAddingAsk, PluginOffer, refusedKey, usePluginAdding } from "./me-plugin-offer.tsx";
import { type Catalog, readCatalog, refusalOf, type Refused } from "./me-plugin-reads.ts";
import { PluginSearch } from "./me-plugin-search.tsx";
import { CapacityNote } from "./shared/capacity-note.tsx";

// プラグインを追加するページ（/me?item=plugins&add=1。docs/nd-factory/plugins.md の「検索して追加するページ」と「追加の前に見せるもの」）。
// 検索の一覧から足すのと、「追加」のメニューから GitHub のリポジトリを読んで足すのは、見せたのと同じ SHA で足す。
// メニューからは、URL を指してコネクタも足せる（フィーチャートグル connectors と connectors.custom が On のときだけ）

/** 欄の文を owner/name にする。リポジトリの URL も受ける。形が違えば null */
function repositoryOf(text: string): string | null {
  const name = text.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/, "");
  return githubRepo.safeParse(name).success ? name : null;
}
const folderOf = (text: string): string | null => pluginPath.safeParse(text.trim().replace(/^\/+|\/+$/g, "")).data ?? null;

type Props = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  // もう入れたもの。読めていなければ null
  plugins: readonly ListRow<"plugins.list">[] | null;
};

/** connectors は、使えるコネクタの種類が無ければ null */
export function PluginAdd({ client, io, plugins, connectors }: Props & { connectors: Connectors | null }) {
  const { t } = useI18n();
  const [form, setForm] = useState<"repository" | "url" | null>(null);
  const head = useRef<HTMLDivElement>(null);
  const cancel = () => {
    setForm(null);
    head.current?.querySelector("button")?.focus();
  };
  return (
    <section className="nd-plugins" data-part="plugin-add">
      <p>
        <Link to={pluginsPath}>‹ {t("settings.me.pluginsAndSecrets")}</Link>
      </p>
      <div ref={head} className="nd-plugin-head">
        <h2>{t("screens.plugins.add.title")}</h2>
        <Menu
          closeOutside
          label={
            <>
              {t("screens.plugins.add.add")} <span aria-hidden="true">▾</span>
            </>
          }
        >
          {(close) => (
            <MenuGroup>
              <MenuItem
                icon="search"
                onSelect={() => {
                  close();
                  setForm("repository");
                }}
              >
                {t("screens.plugins.add.fromRepository")}
              </MenuItem>
              {connectors?.canAddCustom === true ? (
                <MenuItem
                  icon="login"
                  onSelect={() => {
                    close();
                    setForm("url");
                  }}
                >
                  {t("screens.plugins.add.fromUrl")}
                </MenuItem>
              ) : null}
            </MenuGroup>
          )}
        </Menu>
      </div>
      {form === "repository" ? <FromRepository {...{ client, io, plugins }} onCancel={cancel} /> : null}
      {form === "url" && connectors !== null ? <FromUrl connectors={connectors} online={io.online()} onCancel={cancel} /> : null}
      <PluginSearch {...{ client, io, plugins, connectors }} />
    </section>
  );
}

// URL を指して、審査していないコネクタを足す（docs/nd-factory/plugins.md の「URL を自分で足すコネクタの守り」）
function FromUrl({ connectors, online, onCancel }: { connectors: Connectors; online: boolean; onCancel: () => void }) {
  const { t } = useI18n();
  const [url, setUrl] = useState("");
  const hint = useId();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector("input")?.focus(), []);
  const connect = (event: FormEvent) => {
    event.preventDefault();
    if (online && !connectors.action.busy) connectors.connectUrl(url, URL_FORM);
  };
  return (
    <div className="nd-plugin-repository" data-part="custom-url">
      <form ref={form} className="nd-plugin-form" aria-describedby={hint} onSubmit={connect}>
        <TextField label={t("screens.connectors.custom.url")} value={url} onChange={setUrl} />
        <p className="nd-note" id={hint}>
          {t("screens.connectors.custom.hint")}
        </p>
        {connectors.group === undefined ? null : <p data-part="connect-in">{t("screens.connectors.connectIn", { group: connectors.group.name })}</p>}
        <div className="nd-plugin-kinds">
          <Button type="submit" variant="primary" needsConnection={!online} busy={connectors.action.busy}>
            {t("screens.connectors.connect")}
          </Button>
          <Button onClick={onCancel}>{t("common.cancel")}</Button>
        </div>
      </form>
      {connectors.at === URL_FORM ? <ConnectorNotes {...{ connectors, online }} /> : null}
    </div>
  );
}

// GitHub のリポジトリを指して、中身を読む
function FromRepository({ client, io, plugins, onCancel }: Props & { onCancel: () => void }) {
  const { t } = useI18n();
  const online = io.online();
  const [repository, setRepository] = useState("");
  const [folder, setFolder] = useState("");
  const [errors, setErrors] = useState<{ repository?: MessageKey; folder?: MessageKey }>({});
  const [reading, setReading] = useState(false);
  const [refused, setRefused] = useState<Refused | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const hint = useId();
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => form.current?.querySelector("input")?.focus(), []);

  const read = async (event: FormEvent) => {
    event.preventDefault();
    if (reading || !online) return;
    const query = { repository: repositoryOf(repository), path: folderOf(folder) };
    setErrors({
      ...(query.repository === null ? { repository: "screens.plugins.add.repositoryInvalid" } : {}),
      ...(query.path === null ? { folder: "screens.plugins.add.folderInvalid" } : {}),
    });
    if (query.repository === null || query.path === null) return;
    setCatalog(null);
    setRefused(null);
    setReading(true);
    const answer = await readCatalog(client, io, { repository: query.repository, path: query.path });
    setReading(false);
    if ("refused" in answer) setRefused(answer);
    else setCatalog(answer);
  };

  return (
    <div className="nd-plugin-repository" data-part="repository">
      <form ref={form} className="nd-plugin-form" aria-describedby={hint} onSubmit={(event) => void read(event)}>
        <TextField label={t("screens.plugins.add.repository")} value={repository} onChange={setRepository} {...(errors.repository === undefined ? {} : { errorKey: errors.repository })} />
        <TextField label={t("screens.plugins.add.folder")} value={folder} onChange={setFolder} {...(errors.folder === undefined ? {} : { errorKey: errors.folder })} />
        <p className="nd-note" id={hint}>
          {t("screens.plugins.add.hint")}
        </p>
        <div className="nd-plugin-kinds">
          <Button type="submit" variant="primary" needsConnection={!online} busy={reading}>
            {t("screens.plugins.add.read")}
          </Button>
          <Button onClick={onCancel}>{t("common.cancel")}</Button>
        </div>
      </form>
      {reading ? <p role="status">{t("screens.plugins.add.reading")}</p> : null}
      {refused === null ? null : (
        <div role="alert">
          <p className="nd-error" data-reason={refused.refused}>
            {t(refusedKey(refused.refused))}
          </p>
          {refused.capacity === undefined ? null : <CapacityNote capacity={refused.capacity} />}
        </div>
      )}
      {catalog === null ? null : <Found key={`${catalog.repository}/${catalog.commit_sha}`} {...{ client, io, plugins, catalog }} />}
    </div>
  );
}

// 読んだリポジトリにあるもの
function Found({ client, io, plugins, catalog }: Props & { catalog: Catalog }) {
  const { t } = useI18n();
  const adding = usePluginAdding(client, io, plugins);
  const { repository, commit_sha } = catalog;
  const title = t("screens.plugins.add.found", { repository });
  return (
    <section aria-label={title} data-part="found">
      <h2>{title}</h2>
      <ul className="nd-plugin-rows">
        {catalog.plugins.map((folder) => (
          <PluginOffer
            key={folder.path}
            mark={{ "data-folder": folder.path }}
            // 名前を読めないものは、場所で指す
            name={folder.name ?? (folder.path === "" ? repository : folder.path)}
            description={null}
            from={t("screens.plugins.source", { repository: placeText(repository, folder.path) })}
            kind={folder.kind}
            place={{ repository, path: folder.path, commit_sha }}
            refused={refusalOf(folder)}
            {...{ folder, adding }}
            online={io.online()}
          />
        ))}
      </ul>
      {catalog.omitted === 0 ? null : <p data-part="omitted">{t("screens.plugins.add.omitted", { count: catalog.omitted })}</p>}
      <PluginAddingAsk adding={adding} />
    </section>
  );
}
