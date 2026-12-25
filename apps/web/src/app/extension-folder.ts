import { type Unzipped, unzipSync } from "fflate";
import { openDB } from "idb";
import { url, version as latest } from "virtual:nd-browser-extension";
import { isOlderExtension } from "./browser-extension.ts";
import type { ScreenIo } from "./operations.ts";

// 手元の Chrome の拡張機能を、利用者が選んだフォルダーに直に書く（docs/nd-factory/detail/browser-extension.md の「フォルダーに書く」）。
// 使うのは File System Access API で、Chrome の系統のブラウザーにだけある

type Asked = { mode: "readwrite" };
/** 選んだフォルダー。許可の 2 つは、TypeScript の DOM の型にまだ無い */
export type ExtensionFolder = FileSystemDirectoryHandle & { queryPermission(asked: Asked): Promise<PermissionState>; requestPermission(asked: Asked): Promise<PermissionState> };
type Picker = { showDirectoryPicker(options: Asked & { id: string }): Promise<ExtensionFolder> };

const MANIFEST = "manifest.json";
/** 束ねるたびに名前の変わるファイルの置き場（Vite の既定） */
const HASHED = "assets";
/** 空のフォルダーにも、OS が自分で作るファイル */
const OS_FILE = /^(\..*|desktop\.ini)$/i;

/** フォルダーに書けるブラウザーか */
export const canWriteFolder = (): boolean => "showDirectoryPicker" in window;

/** フォルダーを選ばせ、書き込みの許可まで受ける。選ばずに閉じたら null */
export async function pickFolder(): Promise<ExtensionFolder | null> {
  try {
    return await (window as unknown as Picker).showDirectoryPicker({ id: "nd-extension", mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

// 拡張機能は Chrome に 1 つで、サインインした人によらないので、サインアウトでも消さない
const [STORE, KEY] = ["folder", "extension"];
async function withStore<T>(run: (db: Awaited<ReturnType<typeof openDB>>) => Promise<T>): Promise<T> {
  const db = await openDB("nd-extension-folder", 1, { upgrade: (made) => void made.createObjectStore(STORE) });
  try {
    return await run(db);
  } finally {
    db.close();
  }
}
/** 前に選んだフォルダー。無ければ null */
export const rememberedFolder = (): Promise<ExtensionFolder | null> => withStore(async (db) => ((await db.get(STORE, KEY)) as ExtensionFolder | undefined) ?? null);
export const rememberFolder = (folder: ExtensionFolder): Promise<unknown> => withStore((db) => db.put(STORE, folder, KEY));
export const forgetFolder = (): Promise<void> => withStore((db) => db.delete(STORE, KEY));

const isMissing = (error: unknown): boolean => error instanceof DOMException && (error.name === "NotFoundError" || error.name === "TypeMismatchError");
/** 無ければ null */
async function found<T>(asked: Promise<T>): Promise<T | null> {
  try {
    return await asked;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}
async function readJson(folder: FileSystemDirectoryHandle | null, name: string): Promise<unknown> {
  const file = folder && (await found(folder.getFileHandle(name)));
  if (file === null) return null;
  try {
    return JSON.parse(await (await file.getFile()).text());
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/** この拡張機能のフォルダーなら、そのバージョン。空なら empty、ほかのものなら foreign */
async function inspect(folder: FileSystemDirectoryHandle): Promise<{ version: string } | "empty" | "foreign"> {
  const manifest = (await readJson(folder, MANIFEST)) as { name?: unknown; version?: unknown } | null;
  const locales = await found(folder.getDirectoryHandle("_locales"));
  const messages = (await readJson(locales && (await found(locales.getDirectoryHandle("ja"))), "messages.json")) as { name?: { message?: unknown } } | null;
  // マニフェストの名前は文言の名前だけなので、中身は文言のファイルで見る
  if (manifest?.name === "__MSG_name__" && typeof manifest.version === "string" && String(messages?.name?.message).startsWith("nd-factory ")) return { version: manifest.version };
  for await (const [name, { kind }] of folder.entries()) if (kind === "directory" || !OS_FILE.test(name)) return "foreign";
  return "empty";
}

async function writeFile(file: FileSystemFileHandle, content: BufferSource): Promise<void> {
  const stream = await file.createWritable();
  await stream.write(content);
  await stream.close();
}

const isSame = (one: Uint8Array, other: Uint8Array): boolean => one.length === other.length && one.every((byte, at) => byte === other[at]);

/**
 * 変わるファイルをすべて書くか、失敗したら元に戻して投げる。書いた中身は閉じるまでファイルに入らないので、
 * すべてを書き終えてから、マニフェストを最後にして閉じる
 */
async function replaceFiles(folder: FileSystemDirectoryHandle, files: Unzipped): Promise<void> {
  const undo: (() => Promise<unknown>)[] = [];
  const closing: (() => Promise<void>)[] = [];
  const childOf = async (parent: FileSystemDirectoryHandle, name: string) => {
    const kept = await found(parent.getDirectoryHandle(name));
    if (kept !== null) return kept;
    undo.push(() => parent.removeEntry(name));
    return parent.getDirectoryHandle(name, { create: true });
  };
  try {
    for (const path of [...Object.keys(files).filter((one) => one !== MANIFEST), MANIFEST]) {
      const parts = path.split("/");
      const name = parts.pop()!;
      let parent = folder;
      for (const part of parts) parent = await childOf(parent, part);
      const kept = await found(parent.getFileHandle(name));
      const before = kept && (await (await kept.getFile()).arrayBuffer());
      if (before !== null && isSame(new Uint8Array(before), files[path]!)) continue;
      if (kept === null) undo.push(() => parent.removeEntry(name));
      const file = kept ?? (await parent.getFileHandle(name, { create: true }));
      const stream = await file.createWritable();
      undo.push(() => stream.abort());
      await stream.write(files[path] as Uint8Array<ArrayBuffer>);
      closing.push(() => {
        if (before !== null) undo.push(() => writeFile(file, before));
        return stream.close();
      });
    }
    for (const close of closing) await close();
  } catch (error) {
    // 戻せないものがあっても、残りを戻す
    for (const back of undo.reverse()) await back().catch(() => undefined);
    throw error;
  }
}

/** 前のバージョンだけが使っていたファイルを消す。残っても動く */
async function removeOld(folder: FileSystemDirectoryHandle, files: Unzipped): Promise<void> {
  const hashed = await found(folder.getDirectoryHandle(HASHED));
  if (hashed === null) return;
  const old: string[] = [];
  for await (const name of hashed.keys()) if (!Object.hasOwn(files, `${HASHED}/${name}`)) old.push(name);
  await Promise.all(old.map((name) => hashed.removeEntry(name)));
}

/**
 * 配布中の拡張機能を `folder` に書く。もう新しければ書かない。この拡張機能のフォルダーでなければ、何も書かずに foreign を返す。
 * 空のフォルダーを受けるのは、初めて入れるとき（install）だけ
 */
export async function writeExtension(folder: ExtensionFolder, task: "install" | "update", download: NonNullable<ScreenIo["download"]>): Promise<"written" | "foreign"> {
  const asked: Asked = { mode: "readwrite" };
  if ((await folder.queryPermission(asked)) !== "granted" && (await folder.requestPermission(asked)) !== "granted") throw new Error("フォルダーへの書き込みが許可されていない");
  const now = await inspect(folder);
  if (now === "foreign" || (now === "empty" && task === "update")) return "foreign";
  if (now !== "empty" && !isOlderExtension(now.version, latest)) return "written";
  const files = unzipSync(await download(url));
  await replaceFiles(folder, files);
  await removeOld(folder, files).catch(() => undefined);
  return "written";
}
