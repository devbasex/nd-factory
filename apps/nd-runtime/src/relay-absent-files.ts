import { citedOf, missingDocuments } from "@nd-factory/contracts/relay-rules";
import { type ApprovalMaterial, clipRelayExcerpt, RELAY_DOCUMENT_TITLE_MAX, RELAY_DOCUMENTS_MAX, type RelayEvidence, type RelayMaterial } from "@nd-factory/contracts/rows/decisions";
import { z } from "zod";
import type { CommandRunner } from "./command.ts";
import { readGh } from "./relay-contents.ts";
import type { DocumentResolver } from "./relay-documents.ts";

// 元の依頼のファイルのうち、既定のブランチに無いもの（docs/nd-factory/detail/decisions.md の「取り次ぎの資料の並び」、#3905）。
// 既定のブランチに無いファイルは読む資料として指せないので、書き直しに求めると、人へ出せないまま期限を過ぎる。
// 書き直しが指す PR にあるか、どこにも無いと確かめたものだけを、そのことを書いた資料として足す。確かめられなければ足さず、抜けとして断られるままにする。
// プロジェクトに登録していないリポジトリのファイルは、何度打っても確かめられないので、確かめられなかった資料として足す（#3912）。
// コミットも同じで、登録していないリポジトリのものと、クローンを最新にしても見つからないものを足す（#3919）

/** ファイルが今ある所。pull は開いている PR か書き直しが指す PR（cited は指しているか）、nowhere は既定のブランチにも PR にも無い、unregistered はプロジェクトに登録していないリポジトリで確かめようがない */
export type FilePlace = { readonly kind: "default_branch" | "nowhere" | "unregistered" | "unknown" } | { readonly kind: "pull"; readonly number: number; readonly cited: boolean };

/** コミットが今ある所。clone は読む資料として指せる、nowhere はクローンを最新にしても見つからない、unregistered と unknown は FilePlace と同じ */
export type CommitPlace = "clone" | "nowhere" | "unregistered" | "unknown";

const GIT_TIMEOUT_MS = 60_000;
/** 開いている PR を読む数の上限と、GitHub が PR 1 つについて返すファイルの数の上限。達したら、全部は読めていない */
const PULLS_MAX = 1_000;
const PULL_FILES_MAX = 3_000;

const pullFiles = z.array(z.array(z.object({ filename: z.string(), status: z.string() })));
const openPulls = z.array(z.object({ number: z.int(), changedFiles: z.int(), files: z.array(z.object({ path: z.string() })) }));

/** クローンを最新にする git の引数 */
const FETCH = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "origin"] as const;

/** コミットのある所を、クローンの git で確かめるもの。dir はリポジトリのクローンの場所 */
export const commitPlaceReader =
  (git: CommandRunner) =>
  async (dir: string, sha: string): Promise<CommitPlace> => {
    const codeOf = async (args: readonly string[]): Promise<number | null> => (await git(["-C", dir, ...args], { timeoutMs: GIT_TIMEOUT_MS }).catch(() => null))?.code ?? null;
    // rev-parse は、見つからないコミットなら 1、読めないクローンならほかの値で終わるので、2 つを見分けられる
    const find = () => codeOf(["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    if ((await find()) === 0) return "clone";
    if ((await codeOf(FETCH)) !== 0) return "unknown";
    const found = await find();
    if (found === 0) return "clone";
    return found === 1 ? "nowhere" : "unknown";
  };

/** ファイルのある所を、クローンの git と gh で確かめるもの。dir は repo のクローンの場所 */
export const filePlacesReader =
  ({ git, gh }: { readonly git: CommandRunner; readonly gh: CommandRunner }) =>
  async (dir: string, repo: string, paths: readonly string[], cited: readonly number[]): Promise<ReadonlyMap<string, FilePlace>> => {
    const inClone = async (args: readonly string[]): Promise<string | null> => {
      const result = await git(["-C", dir, ...args], { timeoutMs: GIT_TIMEOUT_MS }).catch(() => null);
      return result?.code === 0 ? result.stdout : null;
    };
    // クローンが古いと、既定のブランチに入ったばかりのファイルを無いと読む。先に取り込み、できなければ確かめられないとする
    const isFetched = (await inClone(FETCH)) !== null;
    // ls-tree は、無いパスなら空で成功し、読めないクローンなら失敗するので、2 つを見分けられる
    const onDefault = async (path: string): Promise<boolean | null> => {
      const listed = isFetched ? await inClone(["ls-tree", "--full-tree", "origin/HEAD", "--", path]) : null;
      return listed === null ? null : listed !== "";
    };

    const reads = new Map<number, Promise<ReadonlySet<string> | null>>();
    /** PR が持つ（消していない）ファイル。読めないか、全部は読めなければ null */
    const filesOf = (number: number): Promise<ReadonlySet<string> | null> => {
      const read = reads.get(number) ?? readGh(gh, ["api", "--paginate", "--slurp", `repos/${repo}/pulls/${String(number)}/files?per_page=100`], pullFiles).then((pages) => {
        const files = pages?.flat() ?? null;
        return files === null || files.length >= PULL_FILES_MAX ? null : new Set(files.filter(({ status }) => status !== "removed").map(({ filename }) => filename));
      });
      reads.set(number, read);
      return read;
    };
    /** numbers のうち、path を持つ最初の PR。どれも持たなければ null、読めない PR があって言い切れなければ unknown */
    const holderOf = async (path: string, numbers: readonly number[]): Promise<number | "unknown" | null> => {
      const files = await Promise.all(numbers.map(filesOf));
      const at = files.findIndex((one) => one?.has(path) === true);
      return numbers[at] ?? (files.includes(null) ? "unknown" : null);
    };
    let listing: Promise<z.infer<typeof openPulls> | null> | null = null;
    const readOpen = () => (listing ??= readGh(gh, ["pr", "list", "--repo", repo, "--state", "open", "--limit", String(PULLS_MAX), "--json", "number,changedFiles,files"], openPulls));

    const placeOf = async (path: string): Promise<FilePlace> => {
      const found = await onDefault(path);
      if (found !== false) return { kind: found === null ? "unknown" : "default_branch" };
      const pointed = await holderOf(path, cited);
      if (typeof pointed === "number") return { kind: "pull", number: pointed, cited: true };
      const open = await readOpen();
      if (open === null) return { kind: "unknown" };
      // 一覧のファイルは PR ごとに 100 件までで、消したファイルも含む。当たるものと、載りきらないものを 1 つずつ読む
      const holder = await holderOf(path, open.filter((pull) => pull.changedFiles > pull.files.length || pull.files.some((file) => file.path === path)).map(({ number }) => number));
      if (typeof holder === "number") return { kind: "pull", number: holder, cited: false };
      return { kind: pointed === "unknown" || holder === "unknown" || open.length >= PULLS_MAX ? "unknown" : "nowhere" };
    };
    return new Map(await Promise.all(paths.map(async (path) => [path, await placeOf(path)] as const)));
  };

/** 足した資料に添える、人の読む文。利用者の言語で書く */
const NOTES: Readonly<Record<RelayMaterial["language"], { readonly pull: (pull: string) => string; readonly nowhere: string; readonly unregistered: (ref: string) => string; readonly missingCommit: (ref: string) => string }>> = {
  ja: { pull: (pull) => `まだ取り込まれていないファイルです。Pull Request ${pull} にあります`, nowhere: "元の依頼が挙げたファイルです。GitHub の既定のブランチにも、開いている Pull Request にも無いため、開けません", unregistered: (ref) => `確かめられなかった資料です。元の依頼が挙げた ${ref} は、このプロジェクトに登録していないリポジトリのもののため、あるかどうかも中身も確かめていません`, missingCommit: (ref) => `確かめられなかった資料です。元の依頼が挙げたコミット ${ref} は、リポジトリを最新にしても見つからないため、中身を確かめていません` },
  en: { pull: (pull) => `This file is not merged yet. It is in pull request ${pull}`, nowhere: "The original request cited this file, but it is not on the default branch or in any open pull request on GitHub, so it cannot be opened", unregistered: (ref) => `This document could not be checked. The original request cited ${ref}, which is in a repository not registered in this project, so neither its existence nor its contents were checked`, missingCommit: (ref) => `This document could not be checked. The original request cited commit ${ref}, which was not found even after updating the repository, so its contents were not checked` },
  "zh-Hans": { pull: (pull) => `该文件尚未合并，位于 Pull Request ${pull}`, nowhere: "这是原请求引用的文件，但它既不在 GitHub 的默认分支上，也不在任何未关闭的 Pull Request 中，因此无法打开", unregistered: (ref) => `这是未能确认的资料。原请求引用的 ${ref} 位于未在此项目中注册的仓库，因此未确认它是否存在，也未确认其内容`, missingCommit: (ref) => `这是未能确认的资料。原请求引用的提交 ${ref} 在更新仓库后仍未找到，因此未确认其内容` },
  "zh-Hant": { pull: (pull) => `此檔案尚未合併，位於 Pull Request ${pull}`, nowhere: "這是原請求引用的檔案，但它既不在 GitHub 的預設分支上，也不在任何未關閉的 Pull Request 中，因此無法開啟", unregistered: (ref) => `這是未能確認的資料。原請求引用的 ${ref} 位於未在此專案中註冊的儲存庫，因此未確認它是否存在，也未確認其內容`, missingCommit: (ref) => `這是未能確認的資料。原請求引用的提交 ${ref} 在更新儲存庫後仍未找到，因此未確認其內容` },
  ko: { pull: (pull) => `아직 병합되지 않은 파일입니다. Pull Request ${pull}에 있습니다`, nowhere: "원래 요청이 인용한 파일이지만 GitHub의 기본 브랜치에도, 열려 있는 Pull Request에도 없어 열 수 없습니다", unregistered: (ref) => `확인하지 못한 자료입니다. 원래 요청이 인용한 ${ref}은(는) 이 프로젝트에 등록되지 않은 저장소에 있으므로 존재 여부와 내용을 확인하지 않았습니다`, missingCommit: (ref) => `확인하지 못한 자료입니다. 원래 요청이 인용한 커밋 ${ref}을(를) 저장소를 최신으로 갱신한 뒤에도 찾지 못해 내용을 확인하지 않았습니다` },
  es: { pull: (pull) => `Este archivo aún no se ha fusionado. Está en la pull request ${pull}`, nowhere: "La solicitud original citaba este archivo, pero no está en la rama predeterminada ni en ninguna pull request abierta de GitHub, así que no se puede abrir", unregistered: (ref) => `No se pudo comprobar este documento. La solicitud original citaba ${ref}, que está en un repositorio no registrado en este proyecto, así que no se comprobó ni si existe ni su contenido`, missingCommit: (ref) => `No se pudo comprobar este documento. La solicitud original citaba el commit ${ref}, que no se encontró ni después de actualizar el repositorio, así que no se comprobó su contenido` },
  fr: { pull: (pull) => `Ce fichier n'est pas encore fusionné. Il se trouve dans la pull request ${pull}`, nowhere: "La demande d'origine citait ce fichier, mais il n'est ni sur la branche par défaut ni dans une pull request ouverte sur GitHub ; il ne peut donc pas être ouvert", unregistered: (ref) => `Ce document n'a pas pu être vérifié. La demande d'origine citait ${ref}, qui se trouve dans un dépôt non enregistré dans ce projet ; ni son existence ni son contenu n'ont été vérifiés`, missingCommit: (ref) => `Ce document n'a pas pu être vérifié. La demande d'origine citait le commit ${ref}, introuvable même après la mise à jour du dépôt ; son contenu n'a pas été vérifié` },
  de: { pull: (pull) => `Diese Datei ist noch nicht gemergt. Sie liegt im Pull Request ${pull}`, nowhere: "Die ursprüngliche Anfrage nannte diese Datei, sie liegt aber weder im Standard-Branch noch in einem offenen Pull Request auf GitHub und kann daher nicht geöffnet werden", unregistered: (ref) => `Dieses Dokument konnte nicht geprüft werden. Die ursprüngliche Anfrage nannte ${ref} aus einem Repository, das in diesem Projekt nicht registriert ist; weder Existenz noch Inhalt wurden geprüft`, missingCommit: (ref) => `Dieses Dokument konnte nicht geprüft werden. Die ursprüngliche Anfrage nannte den Commit ${ref}, der auch nach dem Aktualisieren des Repositorys nicht gefunden wurde; der Inhalt wurde nicht geprüft` },
};

type Added = { readonly added: readonly RelayEvidence[]; readonly notes: readonly string[] };
type Missing = ReturnType<typeof missingDocuments>[number];
const isTarget =
  <K extends Missing["target"]["kind"]>(kind: K) =>
  (one: Missing): one is Missing & { readonly target: Extract<Missing["target"], { readonly kind: K }> } =>
    one.target.kind === kind;

/** 足す資料の抜粋の欄。元の依頼のものを残す。登録していないリポジトリのものは、見る人が読めるとは限らないので出さない */
function excerptOf({ excerpt, clipped, redacted }: Missing["evidence"], isUnregistered: boolean): Pick<RelayEvidence, "excerpt" | "clipped" | "redacted"> {
  if (isUnregistered) return { excerpt: "", clipped: false, redacted: false };
  const cut = clipRelayExcerpt(excerpt);
  return { excerpt: cut.excerpt, clipped: clipped || cut.clipped, redacted };
}

async function absentFiles(relay: RelayMaterial, missing: readonly Missing[], repository: string, placesOf: DocumentResolver["placesOf"]): Promise<Added> {
  const files = missing.filter(isTarget("file"));
  // Issue と分かっている資料と、GitHub のものと確かめられない番号（リンクが無い）は、PR として読まない
  const pullsIn = (repo: string): number[] =>
    relay.evidence.flatMap((e) => {
      const cited = e.url === null || e.content?.kind === "issue" ? null : citedOf(e, repository);
      return cited?.target.kind === "issue" && cited.repo.toLowerCase() === repo.toLowerCase() ? [cited.target.number] : [];
    });
  const added: RelayEvidence[] = [];
  const notes: string[] = [];
  for (const key of new Set(files.map(({ repo }) => repo.toLowerCase()))) {
    const group = files.filter((file) => file.repo.toLowerCase() === key);
    const repo = group[0]?.repo ?? key;
    const places = await placesOf(repo, group.map(({ target }) => target.path), pullsIn(repo));
    for (const { name, target: { path }, evidence } of group) {
      const place = places.get(path) ?? { kind: "unknown" };
      if (place.kind === "default_branch") continue;
      if (place.kind === "unknown") {
        notes.push(`資料「${name}」が既定のブランチか PR にあるかを確かめられませんでした。クローンの git fetch と gh が動くかを確かめて、もう一度打ってください`);
        continue;
      }
      const pull = place.kind === "pull" ? `${repo}#${String(place.number)}` : null;
      if (place.kind === "pull" && !place.cited) {
        notes.push(`資料「${name}」は既定のブランチに無く、PR ${String(pull)} にあります。その PR を evidence で指してください。ファイルは evidence に書かなくてよい`);
        continue;
      }
      const isUnregistered = place.kind === "unregistered";
      const text = NOTES[relay.language];
      added.push({
        kind: "file",
        ref: name,
        title: path.length <= RELAY_DOCUMENT_TITLE_MAX ? path : `…${path.slice(1 - RELAY_DOCUMENT_TITLE_MAX)}`,
        command: null,
        note: isUnregistered ? text.unregistered(`${repo}:${path}`) : pull === null ? text.nowhere : text.pull(pull),
        url: place.kind === "pull" ? `https://github.com/${repo}/pull/${String(place.number)}/files` : null,
        content: { kind: "file" },
        ...excerptOf(evidence, isUnregistered),
      });
    }
  }
  return { added, notes };
}

async function absentCommits({ language }: RelayMaterial, missing: readonly Missing[], commitPlaceOf: DocumentResolver["commitPlaceOf"]): Promise<Added> {
  const added: RelayEvidence[] = [];
  const notes: string[] = [];
  for (const { name, repo, target: { sha }, evidence } of missing.filter(isTarget("commit"))) {
    const place = await commitPlaceOf(repo, sha);
    if (place === "clone") continue;
    if (place === "unknown") {
      notes.push(`資料「${name}」のコミットがあるかを確かめられませんでした。クローンの git fetch が動くかを確かめて、もう一度打ってください`);
      continue;
    }
    const isUnregistered = place === "unregistered";
    const text = NOTES[language];
    // 中身（content）は持たせない。取れなかった印を付けると、フロントが元の抜粋を出さない
    added.push({ kind: "commit", ref: name, title: sha, command: null, note: (isUnregistered ? text.unregistered : text.missingCommit)(`${repo}@${sha}`), url: null, ...excerptOf(evidence, isUnregistered) });
  }
  return { added, notes };
}

/**
 * 書き直し（relay）に無い元の依頼のファイルとコミットのうち、読む資料として指せないと確かめたものと、登録していないリポジトリのものを、読む資料の終わりに足す。
 * notes は、足せなかったものの、捌く者に見せる直し方。指せるものは、抜けとして断られるだけなので書かない
 */
export async function withAbsentDocuments(relay: RelayMaterial, material: Pick<ApprovalMaterial, "ask"> | null, repository: string, { placesOf, commitPlaceOf }: Pick<DocumentResolver, "placesOf" | "commitPlaceOf">): Promise<{ readonly relay: RelayMaterial; readonly notes: readonly string[] }> {
  const missing = missingDocuments(relay.evidence, material, repository);
  const found = [await absentFiles(relay, missing, repository, placesOf), await absentCommits(relay, missing, commitPlaceOf)];
  const added = found.flatMap((one) => one.added);
  const notes = found.flatMap((one) => one.notes);
  const over = relay.evidence.length + added.length - RELAY_DOCUMENTS_MAX;
  if (over > 0) return { relay, notes: [...notes, `元の依頼の資料 ${String(added.length)} 件は、読む資料として指せないもので、仕組みが資料に書き足しますが、資料は ${String(RELAY_DOCUMENTS_MAX)} 件までです。evidence を ${String(over)} 件減らしてください`] };
  return { relay: { ...relay, evidence: [...relay.evidence, ...added] }, notes };
}
