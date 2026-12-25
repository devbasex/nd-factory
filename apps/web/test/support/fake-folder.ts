// File System Access API のフォルダーの代わり。書いた中身は、本物と同じく閉じたときに入る

export const OLD_VERSION = "2020.101.1.1";
export const OLD_EXTENSION: Record<string, string> = {
  "manifest.json": JSON.stringify({ name: "__MSG_name__", version: OLD_VERSION }),
  "background.js": "old background",
  "_locales/ja/messages.json": JSON.stringify({ name: { message: "nd-factory Chrome 接続" } }),
  "assets/shared-old.js": "old shared",
};

type Node = Map<string, Node | { bytes: Uint8Array }>;
const isFolder = (node: Node | { bytes: Uint8Array } | undefined): node is Node => node instanceof Map;
const missing = () => new DOMException("missing", "NotFoundError");

/** `files` の入ったフォルダー。`fail` は、そのファイルを初めて書くか閉じるときに 1 回だけ失敗させる。`closed` は書き終えたファイルの並び */
export function fakeFolder(files: Record<string, string>, fail?: { path: string; step: "write" | "close" }) {
  const root: Node = new Map();
  const closed: string[] = [];
  const permission: { now: PermissionState; answer: PermissionState } = { now: "granted", answer: "granted" };
  let left = fail;
  const step = (path: string, name: "write" | "close") => {
    if (left?.path !== path || left.step !== name) return;
    left = undefined;
    throw new Error("disk");
  };
  for (const [path, text] of Object.entries(files)) {
    const parts = path.split("/");
    const name = parts.pop()!;
    let at = root;
    for (const part of parts) {
      const child = (at.get(part) as Node | undefined) ?? new Map();
      at.set(part, child);
      at = child;
    }
    at.set(name, { bytes: new TextEncoder().encode(text) });
  }
  const fileOf = (path: string, file: { bytes: Uint8Array }) => ({
    kind: "file",
    getFile: async () => ({ text: async () => new TextDecoder().decode(file.bytes), arrayBuffer: async () => file.bytes.slice().buffer }),
    createWritable: async () => {
      let next = new Uint8Array();
      let open = true;
      return {
        write: async (content: Uint8Array | ArrayBuffer) => {
          step(path, "write");
          next = new Uint8Array(content);
        },
        close: async () => {
          step(path, "close");
          open = false;
          file.bytes = next;
          closed.push(path);
        },
        abort: async () => {
          if (!open) throw new TypeError("closed");
        },
      };
    },
  });
  const folderOf = (node: Node, base: string): object => ({
    kind: "directory",
    name: "nd-extension",
    queryPermission: async () => permission.now,
    requestPermission: async () => permission.answer,
    getDirectoryHandle: async (name: string, options?: { create?: boolean }) => {
      if (!node.has(name) && options?.create === true) node.set(name, new Map());
      const child = node.get(name);
      if (child === undefined) throw missing();
      if (!isFolder(child)) throw new DOMException("file", "TypeMismatchError");
      return folderOf(child, `${base}${name}/`);
    },
    getFileHandle: async (name: string, options?: { create?: boolean }) => {
      if (!node.has(name) && options?.create === true) node.set(name, { bytes: new Uint8Array() });
      const child = node.get(name);
      if (child === undefined) throw missing();
      if (isFolder(child)) throw new DOMException("folder", "TypeMismatchError");
      return fileOf(`${base}${name}`, child);
    },
    removeEntry: async (name: string) => {
      const child = node.get(name);
      if (isFolder(child) && child.size > 0) throw new DOMException("not empty", "InvalidModificationError");
      if (!node.delete(name)) throw missing();
    },
    keys: async function* () {
      yield* [...node.keys()];
    },
    entries: async function* () {
      for (const [name, child] of [...node]) yield [name, { kind: isFolder(child) ? "directory" : "file" }];
    },
  });
  /** 中のファイルとフォルダーの path */
  const walk = (node: Node, base = ""): [string, Uint8Array | null][] => [...node].flatMap(([name, child]) => (isFolder(child) ? [[`${base}${name}`, null] as [string, null], ...walk(child, `${base}${name}/`)] : [[`${base}${name}`, child.bytes] as [string, Uint8Array]]));
  return { handle: folderOf(root, ""), closed, permission, walk: () => walk(root), folders: () => walk(root).flatMap(([path, bytes]) => (bytes === null ? [path] : [])).sort() };
}

/** フォルダーの中の、ファイルの path と中身 */
export const textsOf = (folder: ReturnType<typeof fakeFolder>): Record<string, string> => Object.fromEntries(folder.walk().flatMap(([path, bytes]) => (bytes === null ? [] : [[path, new TextDecoder().decode(bytes)]])));
