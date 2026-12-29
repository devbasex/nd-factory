import type { PluginProblem } from "@nd-factory/contracts/plugins";
import { type ReactNode, type RefObject, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { type MessageKey, reasonKey } from "../i18n/translate.ts";
import { routePath } from "../routes/route-table.ts";
import { Button } from "../ui/button.tsx";
import { type Folder, type Place, placeKey, RETURN_TO } from "./me-plugin-reads.ts";
import { type SettingsAction, useSettingsAction } from "./shared/settings-action.ts";
import { ActionNotes, AskDialog } from "./shared/settings-parts.tsx";

// 追加のページの 1 行と、追加・「元に戻す」（docs/nd-factory/plugins.md の「追加の前に見せるもの」）。検索の一覧と、読んだリポジトリの一覧が同じ行を使う

type Plugin = ListRow<"plugins.list">;
type Content = Folder["contents"][number];

// 共通の文では、プラグインの追加で何が起きたかが伝わらない理由
type OwnReason = PluginProblem | "catalog_unavailable" | "feature_disabled" | "name_taken" | "not_found" | "plugin_limit";
const REFUSED: Readonly<Record<OwnReason, MessageKey>> = {
  catalog_unavailable: "screens.plugins.refused.catalog_unavailable",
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
export const refusedKey = (reason: string): MessageKey => (Object.hasOwn(REFUSED, reason) ? REFUSED[reason as OwnReason] : reasonKey(reason));

/** Skill だけを持つか。「Skills」の切り替えで出すもの */
export const isSkillOnly = ({ kind, contents }: { kind: Folder["kind"]; contents: readonly Content[] | null }): boolean => kind === "skill" || (contents !== null && contents.length > 0 && contents.every((c) => c.kind === "skill"));

export type PluginAdding = {
  action: SettingsAction;
  isPressed: (place: Place) => boolean;
  isAdded: (place: Place) => boolean;
  add: (place: Place, name: string) => void;
  /** このページで追加したものだけを戻せる。ほかは null */
  undoOf: (place: Place, name: string) => (() => void) | null;
};

/** 追加と「元に戻す」。結果は、押した行の下に出す。plugins は、もう入れたもの（読めていなければ null） */
export function usePluginAdding(client: RouteClient<"R14">, io: ScreenIo, plugins: readonly Plugin[] | null): PluginAdding {
  const action = useSettingsAction(client, io, { returnTo: RETURN_TO, failed: "screens.plugins.add.failed", rejectedKey: (_status, reason) => refusedKey(reason) });
  const [pressed, setPressed] = useState<string | null>(null);
  // このページで追加したもの。placeKey ごとの plugin_id
  const [added, setAdded] = useState<Readonly<Record<string, string>>>({});
  const installed = new Set(plugins?.flatMap(({ repository, path }) => (repository === null || path === null ? [] : [placeKey({ repository, path })])));
  return {
    action,
    isPressed: (place) => pressed === placeKey(place),
    isAdded: (place) => added[placeKey(place)] !== undefined || installed.has(placeKey(place)),
    add: ({ repository, path, commit_sha }, name) => {
      const key = placeKey({ repository, path });
      setPressed(key);
      action.run("plugins.create", { repository, path, commit_sha }, { ids: {} }, { key: "screens.plugins.add.done", params: { name } }, ({ plugin_id }) => setAdded((now) => ({ ...now, [key]: String(plugin_id) })));
    },
    undoOf: (place, name) => {
      const key = placeKey(place);
      const plugin_id = added[key];
      if (plugin_id === undefined) return null;
      return () => {
        setPressed(key);
        action.run("plugins.delete", undefined, { ids: { plugin_id } }, { key: "screens.plugins.removed", params: { name } }, () => setAdded(({ [key]: _undone, ...rest }) => rest));
      };
    },
  };
}

/** 追加と「元に戻す」の確認のダイアログ。usePluginAdding を呼ぶ部品が 1 つ置く。無いと、照合できない間に押しても何も起きない */
export function PluginAddingAsk({ adding }: { adding: PluginAdding }) {
  return <AskDialog action={adding.action} />;
}

/** 見えている間だけ真を渡す。見えるかを確かめられないブラウザーでは、いつも見えているとする */
export function useInView<T extends Element>(onView: ((isIn: boolean) => void) | undefined): RefObject<T | null> {
  const ref = useRef<T>(null);
  const report = useRef(onView);
  useEffect(() => {
    report.current = onView;
  });
  useEffect(() => {
    const tell = (isIn: boolean) => report.current?.(isIn);
    if (ref.current === null || typeof IntersectionObserver === "undefined") {
      tell(true);
      return () => tell(false);
    }
    const observer = new IntersectionObserver((entries) => tell(entries.at(-1)?.isIntersecting === true));
    observer.observe(ref.current);
    return () => {
      observer.disconnect();
      tell(false);
    };
  }, []);
  return ref;
}

type OfferProps = {
  mark: { "data-folder": string } | { "data-offer": string };
  name: string;
  // 用途。元に無ければ null
  description: string | null;
  // 提供元の文
  from: string;
  kind: "plugin" | "skill" | null;
  // 入れる所
  place: Place;
  // 中身。読めていなければ null
  folder: Folder | null;
  // 追加できない理由。追加できるか、まだ分からなければ null
  refused: string | null;
  isReading?: boolean;
  isOfficial?: boolean;
  adding: PluginAdding;
  online: boolean;
  onView?: (isIn: boolean) => void;
};

export function PluginOffer({ mark, name, description, from, kind, place, folder, refused, isReading = false, isOfficial = false, adding, online, onView }: OfferProps) {
  const { t } = useI18n();
  const contents = folder?.contents ?? [];
  const isAdded = adding.isAdded(place);
  const [looking, setLooking] = useState(false);
  const inside = useId();
  const row = useInView<HTMLLIElement>(onView);
  return (
    <li ref={row} {...mark}>
      <div className="nd-plugin-offer">
        <OfferAbout {...{ name, description, from, kind, contents, refused, isReading, isAdded }} />
        <div className="nd-plugin-kinds">
          {contents.length === 0 ? null : (
            <Button aria-label={t(looking ? "screens.plugins.add.closeLookOf" : "screens.plugins.add.lookOf", { name })} aria-expanded={looking} aria-controls={looking ? inside : undefined} onClick={() => setLooking(!looking)}>
              {t(looking ? "screens.plugins.closeLook" : "screens.plugins.look")}
            </Button>
          )}
          <OfferActions {...{ name, place, adding, online }} canAdd={folder !== null && refused === null && !isAdded} />
        </div>
      </div>
      {adding.isPressed(place) ? <ActionNotes action={adding.action} online={online} /> : null}
      {looking && folder !== null ? (
        <div id={inside} className="nd-plugin-more" data-part="look">
          <Inside {...{ folder, place, isOfficial }} />
        </div>
      ) : null}
    </li>
  );
}

type OfferAboutProps = Pick<OfferProps, "name" | "description" | "from" | "kind" | "refused"> & { contents: readonly Content[]; isReading: boolean; isAdded: boolean };

// 名前・用途・提供元・中身の数と、追加できない理由
function OfferAbout({ name, description, from, kind, contents, refused, isReading, isAdded }: OfferAboutProps) {
  const { t } = useI18n();
  const counts = kindsOf(contents).map((each) => `${t(`screens.plugins.contents.${each}`)} ${contents.filter((c) => c.kind === each).length}`);
  return (
    <div>
      <strong>{name}</strong> {kind === null ? null : <span className="nd-badge">{t(`screens.plugins.kind.${kind}`)}</span>}
      {description === null ? null : <p data-part="description">{description}</p>}
      <p className="nd-note" data-part="from">
        {from}
      </p>
      {counts.length === 0 ? null : (
        <p className="nd-note" data-part="counts">
          {t("screens.plugins.add.counts", { counts: counts.join(" ・ ") })}
        </p>
      )}
      {isReading ? <p className="nd-note">{t("screens.plugins.add.readingContents")}</p> : null}
      {refused === null ? null : (
        <p className="nd-error" data-reason={refused}>
          {isAdded ? null : `${t("screens.plugins.add.cannot")} `}
          {t(refusedKey(refused))}
        </p>
      )}
    </div>
  );
}

// 「追加」と「元に戻す」
function OfferActions({ name, place, adding, online, canAdd }: Pick<OfferProps, "name" | "place" | "adding" | "online"> & { canAdd: boolean }) {
  const { t } = useI18n();
  const isAdded = adding.isAdded(place);
  const isPressed = adding.isPressed(place);
  const undo = adding.undoOf(place, name);
  const act = useRef<HTMLSpanElement>(null);
  // 押したボタンは結果が出ると入れ替わるので、入れ替わった先へフォーカスを移す
  useEffect(() => {
    if (isPressed && document.activeElement === document.body) act.current?.querySelector("button")?.focus();
  }, [isPressed, isAdded, undo === null]);
  return (
    <span ref={act} className="nd-plugin-kinds">
      {isAdded ? <span className="nd-result">✓ {t("screens.plugins.add.already")}</span> : null}
      {undo === null ? null : (
        <Button needsConnection={!online} busy={adding.action.busy} onClick={undo}>
          {t("instantSave.undo")}
        </Button>
      )}
      {canAdd ? (
        <Button variant="primary" aria-label={t("screens.plugins.add.addOf", { name })} needsConnection={!online} busy={adding.action.busy} onClick={() => adding.add(place, name)}>
          {t("screens.plugins.add.add")}
        </Button>
      ) : null}
    </span>
  );
}

// 「中身を見る」。それぞれの名前と、つなぐ先・使うシークレット・届く範囲・固定するバージョン
function Inside({ folder: { contents, mcp_hosts, secret_names }, place: { repository, path, commit_sha }, isOfficial }: { folder: Folder; place: Place; isOfficial: boolean }): ReactNode {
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
      {isOfficial ? (
        <>
          <p data-part="not-safe">{t("screens.plugins.add.notSafe")}</p>
          <p className="nd-note">{t("screens.plugins.source", { repository: placeText(repository, path) })}</p>
        </>
      ) : null}
      <p data-part="claude-only">{t("screens.plugins.add.claudeOnly")}</p>
      <p className="nd-note">{t("screens.plugins.add.pinned", { version: commit_sha.slice(0, 7) })}</p>
    </>
  );
}

/** リポジトリと、その中のフォルダ */
export const placeText = (repository: string, path: string): string => (path === "" ? repository : `${repository}/${path}`);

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
