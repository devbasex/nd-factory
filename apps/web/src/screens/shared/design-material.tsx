import { imageTypeOf } from "@nd-factory/contracts/image-type";
import type { ItemOf } from "@nd-factory/contracts/operation";
import { fromBase64 } from "@nd-factory/core/editor-relay";
import GithubSlugger from "github-slugger";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import type { OpNamed, RouteClient } from "../../app/operations.ts";
import { useI18n } from "../../i18n/context.ts";
import type { MessageKey } from "../../i18n/translate.ts";
import { documentsPath } from "../../routes/route-table.ts";
import { Button } from "../../ui/button.tsx";
import { openModal } from "../../ui/open-modal.ts";
import { UrlText } from "../../ui/url-text.tsx";
import type { Approval } from "./approval-material.tsx";
import { useReturnPlace } from "./return-place.ts";

// 設計の承認の、先に作った設計書とモック（docs/nd-factory/detail/decisions.md の「設計書とモックの項目」、#2697）。設計・リリース承認の Issue ごとの並び（release-designs.tsx）も、ここの部品を使う。
// 設計書と HTML のモックは文書ビューアで、画像はこのページの上に重ねて開く。画像を閉じると、読んでいた位置に戻る

export type DesignRow = NonNullable<NonNullable<Approval["material"]>["designs"]>[number];
export type KnownDesign = Extract<DesignRow, { state: "known" }>;
type ImageItem = ItemOf<OpNamed<"documents.image">>;
type Mock = KnownDesign["mocks"][number];

/** 画像 1 つの中身を読む口 */
export type DesignImageLoader = (item: ImageItem) => Promise<Blob>;

/** 承認を読むクライアントで、画像を読む口を作る。読めなければ投げる */
export const designImageLoader =
  (client: RouteClient<"R6">): DesignImageLoader =>
  async (item) => {
    const reply = await client.call("documents.image", [item]);
    const result = reply.kind === "response" && reply.result.ok ? reply.result.results[0] : undefined;
    if (result?.ok !== true) throw new Error("画像を読めない");
    return new Blob([fromBase64(result.item.data)], { type: result.item.media_type });
  };

/** 画像を読む口。渡していない所では、画像を読めないと出す */
export const DesignImageContext = createContext<DesignImageLoader | null>(null);

const BLOB_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/blob\/([0-9a-f]{40})\//;

/** GitHub のファイルの URL が指すリポジトリとコミット。違う形なら null */
function placeOf(url: string): { repository: string; commit: string } | null {
  const [, repository, commit] = BLOB_URL.exec(url) ?? [];
  return repository === undefined || commit === undefined ? null : { repository, commit };
}

type FileProps = { projectId: string; pr: number; path: string; url: string };

/** 文書ビューアで、その Pull Request の版の文書を開くリンク。どのリポジトリか分からなければ、名前だけを出す */
export function DocumentLink({ projectId, pr, path, url, chapter, children }: FileProps & { chapter?: string; children: string }) {
  const place = placeOf(url);
  if (place === null) return <span>{children}</span>;
  const hash = chapter === undefined ? "" : new GithubSlugger().slug(chapter.replace(/^#+\s+/, ""));
  return <Link to={documentsPath(projectId, { repo: place.repository, ref: `pr:${pr}`, path }, hash)}>{children}</Link>;
}

/** 画像を元の大きさで重ねて開く */
function FullImage({ src, name, onClose }: { src: string; name: string; onClose: () => void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const heading = useId();
  useEffect(() => openModal(ref.current), []);
  return (
    <dialog ref={ref} className="nd-dialog nd-mock-dialog" aria-labelledby={heading} onClose={onClose}>
      <h2 id={heading}>{name}</h2>
      <div className="nd-scroll" tabIndex={0}>
        <img src={src} alt={name} />
      </div>
      <div className="nd-dialog-actions">
        <Button onClick={onClose}>{t("common.close")}</Button>
      </div>
    </dialog>
  );
}

export function MockImage({ projectId, pr, mock }: { projectId: string; pr: number; mock: Mock }) {
  const { t } = useI18n();
  const load = useContext(DesignImageContext);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  const { path, screen } = mock;
  const { repository, commit } = placeOf(mock.url) ?? {};
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    setUrl(null);
    setFailed(false);
    const read = load === null || repository === undefined || commit === undefined ? Promise.reject(new Error("画像を読む先が無い")) : load({ project_id: projectId as ImageItem["project_id"], repository, commit, path, pull_request: pr });
    read.then(
      (blob) => {
        if (!live) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      },
      () => {
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
      if (made !== null) URL.revokeObjectURL(made);
    };
  }, [load, projectId, repository, commit, path, pr]);
  return (
    <li data-mock={failed ? "failed" : url === null ? "loading" : "shown"}>
      {url === null ? (
        <>
          <p>{screen}</p>
          <p className="nd-note" role={failed ? "alert" : "status"}>
            {t(failed ? "screens.approvalDetail.designs.imageFailed" : "screens.approvalDetail.designs.imageLoading")}
          </p>
          {failed && repository !== undefined ? (
            <a href={mock.url} target="_blank" rel="noopener noreferrer">
              {t("screens.approvalDetail.designs.openGithub")}
            </a>
          ) : null}
        </>
      ) : (
        <button type="button" className="nd-mock" onClick={() => setOpen(true)}>
          <img src={url} alt="" onError={() => { setUrl(null); setFailed(true); }} />
          <span>{screen}</span>
        </button>
      )}
      {open && url !== null ? <FullImage src={url} name={screen} onClose={() => setOpen(false)} /> : null}
    </li>
  );
}

/** Issue 1 件の設計書の章とモック。chaptersKey は章の見出し */
export function Files({ row, projectId, chaptersKey = "screens.approvalDetail.designs.chapters" }: { row: KnownDesign; projectId: string; chaptersKey?: MessageKey }) {
  const { t } = useI18n();
  const { pr, chapters, mocks } = row;
  return (
    <>
      {chapters.length === 0 ? null : (
        <section data-designs="chapters">
          <h4>{t(chaptersKey)}</h4>
          <ul className="nd-chapters">
            {chapters.map(({ path, chapter, change, url }, index) => (
              <li key={index}>
                <DocumentLink projectId={projectId} pr={pr} path={path} url={url} chapter={chapter}>
                  {t("screens.approvalDetail.designs.chapter", { path, chapter })}
                </DocumentLink>
                <br />
                <UrlText text={change} />
              </li>
            ))}
          </ul>
        </section>
      )}
      {mocks.length === 0 ? null : (
        <section data-designs="mocks">
          <h4>{t("screens.approvalDetail.designs.mocks")}</h4>
          <ul className="nd-mocks">
            {mocks.map((mock, index) =>
              imageTypeOf(mock.path) === null ? (
                <li key={index}>
                  <DocumentLink projectId={projectId} pr={pr} path={mock.path} url={mock.url}>
                    {mock.screen}
                  </DocumentLink>
                </li>
              ) : (
                <MockImage key={index} projectId={projectId} pr={pr} mock={mock} />
              ),
            )}
          </ul>
        </section>
      )}
    </>
  );
}

/** 先に作った設計書とモックの節。設計の承認だけが出し、項目を知らせない前の版の資料では何も出さない。nested は、ほかの見出しの中に置くか */
export function DesignMaterial({ approval, nested = false }: { approval: Approval; nested?: boolean }) {
  const { t } = useI18n();
  const place = useReturnPlace<HTMLElement>(approval.approval_id);
  const rows = approval.material?.designs;
  if (approval.gate !== "design" || rows === undefined || rows.length === 0) return null;
  const known = rows.filter((row) => row.state === "known");
  const has = (part: "chapters" | "mocks"): boolean => known.some((row) => row[part].length > 0);
  const Title = nested ? "h4" : "h3";
  const title = has("chapters") && !has("mocks") ? "onlyChapters" : has("mocks") && !has("chapters") ? "onlyMocks" : "title";
  return (
    <section data-part="designs" {...place}>
      <Title>{t(`screens.approvalDetail.designs.${title}`)}</Title>
      {rows.map((row) => (
        <div key={row.pr} data-told={row.state}>
          {row.state === "known" ? (
            <Files row={row} projectId={approval.project_id} />
          ) : (
            <p className="nd-note">
              <UrlText text={row.state === "none" ? t("screens.approvalDetail.told.none", { detail: row.detail }) : t("screens.approvalDetail.told.unavailable", { reason: row.reason })} />
            </p>
          )}
        </div>
      ))}
    </section>
  );
}
