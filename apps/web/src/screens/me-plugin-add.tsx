import { type PluginProblem, pluginPath } from "@nd-factory/contracts/plugins";
import { githubRepo } from "@nd-factory/contracts/values";
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import type { ListRow, OneItem, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { TextField } from "../ui/text-field.tsx";
import { handleAuthReply } from "./shared/reply-verdict.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// プラグインを追加するページ（/me?item=plugins&add=1。docs/nd-factory/plugins.md の「検索して追加するページ」と「追加の前に見せるもの」）。
// GitHub のリポジトリを読んで中身と届く範囲を見せ、見せたのと同じ SHA で足す

type Plugin = ListRow<"plugins.list">;
type Catalog = OneItem<"plugin_catalog.get">;
type Folder = Catalog["plugins"][number];
type Content = Folder["contents"][number];
type Query = { repository: string; path: string };

const RETURN_TO = "/me";
const PLUGINS_PATH = `${routePath("R14")}?item=plugins`;
export const PLUGIN_ADD_PATH = `${PLUGINS_PATH}&add=1`;

// 共通の文では、プラグインの追加で何が起きたかが伝わらない理由
type OwnReason = PluginProblem | "feature_disabled" | "name_taken" | "not_found" | "plugin_limit";
const REFUSED: Readonly<Record<OwnReason, MessageKey>> = {
  feature_disabled: "screens.plugins.refused.feature_disabled",
  name_taken: "screens.plugins.refused.name_taken",
  not_found: "screens.plugins.refused.not_found",
  plugin_invalid: "screens.plugins.refused.plugin_invalid",
  plugin_limit: "screens.plugins.refused.plugin_limit",
  plugin_needs_secret_setting: "screens.plugins.refused.plugin_needs_secret_setting",
  plugin_needs_writable_folder: "screens.plugins.refused.plugin_needs_writable_folder",
  plugin_too_large: "screens.plugins.refused.plugin_too_large",
  reserved_name: "screens.plugins.refused.reserved_name",
};
const refusedKey = (reason: string): MessageKey => (Object.hasOwn(REFUSED, reason) ? REFUSED[reason as OwnReason] : reasonKey(reason));

/** 欄の文を owner/name にする。リポジトリの URL も受ける。形が違えば null */
function repositoryOf(text: string): string | null {
  const name = text.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/, "");
  return githubRepo.safeParse(name).success ? name : null;
}
const folderOf = (text: string): string | null => pluginPath.safeParse(text.trim().replace(/^\/+|\/+$/g, "")).data ?? null;

// リポジトリの中身。読めなければ、断られた理由
async function readCatalog(client: RouteClient<"R14">, io: ScreenIo, query: Query): Promise<Catalog | { refused: string }> {
  const send = () => client.call("plugin_catalog.get", [query]);
  let reply = await send();
  if ((await handleAuthReply(reply, io.auth, RETURN_TO)) === "retry") reply = await send();
  if (reply.kind !== "response") return { refused: "unavailable" };
  if (!reply.result.ok) return { refused: reply.result.reason };
  const [first] = reply.result.results;
  if (first === undefined) return { refused: "unavailable" };
  return first.ok ? first.item : { refused: first.reason };
}

type Props = {
  client: RouteClient<"R14">;
  io: ScreenIo;
  // もう入れたもの。読めていなければ null
  plugins: readonly Plugin[] | null;
};

export function PluginAdd({ client, io, plugins }: Props) {
  const { t } = useI18n();
  const online = io.online();
  const [repository, setRepository] = useState("");
  const [folder, setFolder] = useState("");
  const [errors, setErrors] = useState<{ repository?: MessageKey; folder?: MessageKey }>({});
  const [reading, setReading] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const hint = useId();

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
    const answer = await readCatalog(client, io, query as Query).catch(() => ({ refused: "unavailable" }));
    setReading(false);
    if ("refused" in answer) setRefused(answer.refused);
    else setCatalog(answer);
  };

  return (
    <section className="nd-plugins" data-part="plugin-add">
      <p>
        <Link to={PLUGINS_PATH}>‹ {t("settings.me.pluginsAndSecrets")}</Link>
      </p>
      <h2>{t("screens.plugins.add.title")}</h2>
      <form className="nd-plugin-form" aria-describedby={hint} onSubmit={(event) => void read(event)}>
        <TextField label={t("screens.plugins.add.repository")} value={repository} onChange={setRepository} {...(errors.repository === undefined ? {} : { errorKey: errors.repository })} />
        <TextField label={t("screens.plugins.add.folder")} value={folder} onChange={setFolder} {...(errors.folder === undefined ? {} : { errorKey: errors.folder })} />
        <p className="nd-note" id={hint}>
          {t("screens.plugins.add.hint")}
        </p>
        <Button type="submit" variant="primary" needsConnection={!online} busy={reading}>
          {t("screens.plugins.add.read")}
        </Button>
      </form>
      {reading ? <p role="status">{t("screens.plugins.add.reading")}</p> : null}
      {refused === null ? null : (
        <p className="nd-error" role="alert" data-reason={refused}>
          {t(refusedKey(refused))}
        </p>
      )}
      {catalog === null ? null : <Found key={`${catalog.repository}/${catalog.commit_sha}`} {...{ client, io, plugins, catalog }} />}
    </section>
  );
}

// 読んだリポジトリにあるもの。追加と「元に戻す」の結果は、押した行の下に出す
function Found({ client, io, plugins, catalog }: Props & { catalog: Catalog }) {
  const { t } = useI18n();
  const action = useSettingsAction(client, io, { returnTo: RETURN_TO, failed: "screens.plugins.add.failed", rejectedKey: (_status, reason) => refusedKey(reason) });
  const [pressed, setPressed] = useState<string | null>(null);
  // このページで追加したもの。パスごとの plugin_id
  const [added, setAdded] = useState<Readonly<Record<string, string>>>({});
  const { repository, commit_sha } = catalog;

  const add = ({ path, name }: Folder) => {
    setPressed(path);
    action.run("plugins.create", { repository, path, commit_sha }, { ids: {} }, { key: "screens.plugins.add.done", params: { name: name ?? "" } }, ({ plugin_id }) => setAdded((now) => ({ ...now, [path]: String(plugin_id) })));
  };
  const undo = ({ path, name }: Folder, plugin_id: string) => {
    setPressed(path);
    action.run("plugins.delete", undefined, { ids: { plugin_id } }, { key: "screens.plugins.removed", params: { name: name ?? "" } }, () => setAdded(({ [path]: _undone, ...rest }) => rest));
  };

  const title = t("screens.plugins.add.found", { repository });
  return (
    <section aria-label={title} data-part="found">
      <h2>{title}</h2>
      <ul className="nd-plugin-rows">
        {catalog.plugins.map((folder) => {
          const id = added[folder.path];
          return (
            <FolderItem
              key={folder.path}
              {...{ folder, repository, commit_sha, action }}
              online={io.online()}
              isPressed={pressed === folder.path}
              isAdded={id !== undefined || (plugins ?? []).some((one) => one.repository === repository && one.path === folder.path)}
              onAdd={() => add(folder)}
              onUndo={id === undefined ? null : () => undo(folder, id)}
            />
          );
        })}
      </ul>
      {catalog.omitted === 0 ? null : <p data-part="omitted">{t("screens.plugins.add.omitted", { count: catalog.omitted })}</p>}
      <AskDialog action={action} />
    </section>
  );
}

type FolderProps = {
  folder: Folder;
  repository: string;
  commit_sha: string;
  action: SettingsAction;
  online: boolean;
  isPressed: boolean;
  isAdded: boolean;
  onAdd: () => void;
  // このページで追加したものだけを戻せる
  onUndo: (() => void) | null;
};

function FolderItem({ folder, repository, commit_sha, action, online, isPressed, isAdded, onAdd, onUndo }: FolderProps) {
  const { t } = useI18n();
  const { path, kind, contents, problem } = folder;
  // 名前を読めないものは、場所で指す
  const name = folder.name ?? (path === "" ? repository : path);
  const [looking, setLooking] = useState(false);
  const inside = useId();
  const act = useRef<HTMLSpanElement>(null);
  // 押したボタンは結果が出ると入れ替わるので、入れ替わった先へフォーカスを移す
  useEffect(() => {
    if (isPressed && document.activeElement === document.body) act.current?.querySelector("button")?.focus();
  }, [isPressed, isAdded, onUndo === null]);
  const counts = kindsOf(contents).map((each) => `${t(`screens.plugins.contents.${each}`)} ${contents.filter((c) => c.kind === each).length}`);
  return (
    <li data-folder={path}>
      <strong>{name}</strong> {kind === null ? null : <span className="nd-badge">{t(`screens.plugins.kind.${kind}`)}</span>}
      <p className="nd-note">{t("screens.plugins.source", { repository: path === "" ? repository : `${repository}/${path}` })}</p>
      {counts.length === 0 ? null : <p className="nd-note">{t("screens.plugins.add.counts", { counts: counts.join(" ・ ") })}</p>}
      {problem === null ? null : (
        <p className="nd-error" data-reason={problem}>
          {t("screens.plugins.add.cannot")} {t(refusedKey(problem))}
        </p>
      )}
      <div className="nd-plugin-kinds">
        {contents.length === 0 ? null : (
          <Button aria-label={t(looking ? "screens.plugins.add.closeLookOf" : "screens.plugins.add.lookOf", { name })} aria-expanded={looking} aria-controls={looking ? inside : undefined} onClick={() => setLooking(!looking)}>
            {t(looking ? "screens.plugins.closeLook" : "screens.plugins.look")}
          </Button>
        )}
        <span ref={act} className="nd-plugin-kinds">
          {isAdded ? <span className="nd-result">✓ {t("screens.plugins.add.already")}</span> : null}
          {onUndo !== null ? (
            <Button needsConnection={!online} busy={action.busy} onClick={onUndo}>
              {t("instantSave.undo")}
            </Button>
          ) : isAdded || problem !== null ? null : (
            <Button variant="primary" aria-label={t("screens.plugins.add.addOf", { name })} needsConnection={!online} busy={action.busy} onClick={onAdd}>
              {t("screens.plugins.add.add")}
            </Button>
          )}
        </span>
      </div>
      {isPressed ? <ActionNotes action={action} online={online} /> : null}
      {looking ? (
        <div id={inside} className="nd-plugin-more" data-part="look">
          <Inside {...{ folder, commit_sha }} />
        </div>
      ) : null}
    </li>
  );
}

// 「中身を見る」。それぞれの名前と、つなぐ先・使うシークレット・届く範囲・固定するバージョン
function Inside({ folder: { contents, mcp_hosts, secret_names }, commit_sha }: { folder: Folder; commit_sha: string }): ReactNode {
  const { t } = useI18n();
  // AI の許可を通らずに動くもの
  const runsUnasked = contents.some(({ kind }) => kind === "hook" || kind === "mcp_server");
  return (
    <>
      <PluginContents contents={contents} />
      {mcp_hosts.length === 0 ? null : <p>{t("screens.plugins.add.hosts", { hosts: mcp_hosts.join(", ") })}</p>}
      {secret_names.length === 0 ? null : (
        <p data-part="secrets">
          {t("screens.plugins.add.secrets", { names: secret_names.join(", ") })} <Link to={`${routePath("R14")}?item=secrets`}>{t("screens.plugins.secrets")}</Link>
        </p>
      )}
      <p>{t("screens.plugins.add.scope")}</p>
      {runsUnasked ? <p data-part="unasked">{t("screens.plugins.add.unasked")}</p> : null}
      <p data-part="claude-only">{t("screens.plugins.add.claudeOnly")}</p>
      <p className="nd-note">{t("screens.plugins.add.pinned", { version: commit_sha.slice(0, 7) })}</p>
    </>
  );
}

const kindsOf = (contents: readonly Content[]): Content["kind"][] => [...new Set(contents.map((c) => c.kind))];

/** 中身の名前を、種類ごとに並べる */
export function PluginContents({ contents }: { contents: readonly Content[] }) {
  const { t } = useI18n();
  return (
    <ul data-part="contents">
      {kindsOf(contents).map((kind) => (
        <li key={kind}>
          <strong>{t(`screens.plugins.contents.${kind}`)}</strong>: {contents.filter((c) => c.kind === kind).map((c) => c.name).join(", ")}
        </li>
      ))}
    </ul>
  );
}
