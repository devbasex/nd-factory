import { useEffect } from "react";
import type { ListRow, RouteClient, ScreenIo } from "../app/operations.ts";
import { useI18n } from "../i18n/context.ts";
import { Button } from "../ui/button.tsx";
import { refusedKey } from "./me-plugin-offer.tsx";
import { type Folder, placeKey, refusalOf, usePluginFolders } from "./me-plugin-reads.ts";
import { changesTo, type Used } from "./plugin-removal.ts";
import { CapacityNote } from "./shared/capacity-note.tsx";
import { type Change, type InstantSave, SaveResult } from "./shared/instant-save.tsx";
import type { DoneNote } from "./shared/settings-action.ts";

// 「⋯」の中の、「使うプロジェクト」と新しいバージョン（docs/nd-factory/plugins.md の「「プラグイン」のページ」）。使うプロジェクトは、プラグインとコネクタの行が同じものを使う

type Plugin = ListRow<"plugins.list">;

/** 使うかを選ぶ 1 か所。プロジェクトの ID か、これから作るプロジェクト */
export type UseSpot = { readonly id: string; readonly name: string } | "future";

const isUsed = ({ project_ids, future_projects }: Used, spot: UseSpot): boolean => (spot === "future" ? future_projects === true : project_ids.includes(spot.id));

/** 使うプロジェクトを 1 か所だけ変える。send は、変える値と読んだ版から、送る操作を作る */
export function projectChange<S extends Used & { readonly version: number }>(row: S, spot: UseSpot, { target, name, send }: { target: string; name: string; send: (values: object, version: number) => ReturnType<Change<S>["call"]> }): Change<S> {
  const isOn = !isUsed(row, spot);
  const others = (ids: readonly string[], id: string) => ids.filter((one) => one !== id);
  const done: DoneNote =
    spot === "future"
      ? { key: isOn ? "screens.plugins.projects.futureOn" : "screens.plugins.projects.futureOff", params: { name } }
      : { key: isOn ? "screens.plugins.projects.on" : "screens.plugins.projects.off", params: { name, project: spot.name } };
  return {
    target,
    part: "projects",
    next: (now) => (spot === "future" ? { ...now, future_projects: isOn } : { ...now, project_ids: [...others(now.project_ids, spot.id), ...(isOn ? [spot.id] : [])] }),
    call: (after, base) => send(changesTo(after, base)[0] ?? {}, base.version),
    landed: (now, after) => isUsed(now, spot) === isUsed(after, spot),
    done,
    undo: { done: { key: "screens.plugins.undone", params: { name } } },
  };
}

type ChoiceProps<S> = {
  row: Used;
  target: string;
  /** 見えるプロジェクトの ID と名前。読めていなければ null */
  projects: ReadonlyMap<string, string> | null;
  isConnector?: boolean;
  online: boolean;
  busy: boolean;
  save: InstantSave<S>;
  onChange: (spot: UseSpot) => void;
};

export function ProjectChoice<S>({ row, target, projects, isConnector = false, online, busy, save, onChange }: ChoiceProps<S>) {
  const { t } = useI18n();
  const box = (key: string, spot: UseSpot, label: string) => (
    <label key={key}>
      <input type="checkbox" checked={isUsed(row, spot)} disabled={!online || busy} onChange={() => onChange(spot)} />
      {label}
    </label>
  );
  return (
    <div data-save-part="projects">
      <fieldset className="nd-field nd-plugin-projects" data-part="projects">
        <legend>{t("screens.plugins.projects.title")}</legend>
        {isConnector ? <p className="nd-note">{t("screens.plugins.projects.connectorHint")}</p> : null}
        {projects === null ? <p className="nd-note">{t("screens.plugins.projects.unread")}</p> : [...projects].map(([id, name]) => box(id, { id, name }, name))}
        {box("future", "future", t("screens.plugins.projects.future"))}
      </fieldset>
      <SaveResult save={save} target={target} part="projects" online={online} />
    </div>
  );
}

type Contents = Folder["contents"];
const without = (from: Contents, other: Contents): Contents => from.filter(({ kind, name }) => !other.some((one) => one.kind === kind && one.name === name));

/** 新しいバージョンと、変わる中身。sha が変わったら作り直す（読んだ中身を持ち越さない） */
export function NewVersion({ client, io, plugin, sha, busy, onUpdate }: { client: RouteClient<"R14">; io: ScreenIo; plugin: Plugin; sha: Plugin["commit_sha"]; busy: boolean; onUpdate: (contents: Contents | null) => void }) {
  const { t } = useI18n();
  const { name, repository, path, commit_sha } = plugin;
  const folders = usePluginFolders(client, io);
  const place = repository === null || path === null ? null : { repository, path, commit_sha: sha };
  useEffect(() => {
    if (place !== null) folders.want([place]);
  });
  const found = place === null ? undefined : folders.known[placeKey(place)];
  const folder = found === undefined || "refused" in found ? null : found;
  const refused = refusalOf(found);
  return (
    <div data-part="new-version">
      <p>
        {t("screens.plugins.version.next")} <code>{sha.slice(0, 7)}</code>
      </p>
      {folder !== null && refused === null ? <Differences before={plugin.contents} after={folder.contents} /> : null}
      {folders.stopped !== null ? (
        <p className="nd-note">
          {t("screens.plugins.version.unread")} {t(refusedKey(folders.stopped))}
        </p>
      ) : found === undefined && place !== null ? (
        <p className="nd-note">{t("screens.plugins.add.readingContents")}</p>
      ) : null}
      {refused === null ? (
        <>
          <p className="nd-note">{t("screens.plugins.version.pinned", { version: commit_sha.slice(0, 7) })}</p>
          <Button variant="primary" aria-label={t("screens.plugins.version.updateOf", { name })} needsConnection={!io.online()} busy={busy} onClick={() => onUpdate(folder?.contents ?? null)}>
            {t("screens.plugins.version.update")}
          </Button>
        </>
      ) : (
        <>
          <p className="nd-error" data-reason={refused.refused}>
            {t("screens.plugins.version.cannot")} {t(refusedKey(refused.refused))}
          </p>
          {refused.capacity === undefined ? null : <CapacityNote capacity={refused.capacity} />}
        </>
      )}
    </div>
  );
}

function Differences({ before, after }: { before: Contents | null; after: Contents }) {
  const { t } = useI18n();
  if (before === null) return null;
  const namesOf = (contents: Contents) => contents.map(({ kind, name }) => `${t(`screens.plugins.contents.${kind}`)} ${name}`).join(", ");
  const [added, removed] = [without(after, before), without(before, after)];
  return (
    <ul data-part="differences">
      {added.length === 0 ? null : <li>{t("screens.plugins.version.added", { names: namesOf(added) })}</li>}
      {removed.length === 0 ? null : <li>{t("screens.plugins.version.removed", { names: namesOf(removed) })}</li>}
      {added.length + removed.length === 0 ? <li>{t("screens.plugins.version.same")}</li> : null}
    </ul>
  );
}
