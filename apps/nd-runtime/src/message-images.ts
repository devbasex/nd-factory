import { createHash } from "node:crypto";
import { lchown, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CollectRequest, MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { fileTypeFromBuffer } from "file-type";
import { isErrno, writeFileAtomic } from "./state.ts";

// 会話の文に添えた画像を、一時置き場から取って共有ディレクトリの `images/<入力の ID>/<番号>.<拡張子>` に書く部分
// （docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。取り出し先の URL と画像の中身はログに出さない

const IMAGES_DIR = "images";
/** コンテナの中の画像を残す長さ（ミリ秒） */
const KEEP_MS = 7 * 86_400_000;
const FETCH_TIMEOUT_MS = 60_000;
/** 取れないか書けないときに試す回数。試すたびに、新しい取り出し先を受け取り直す */
const ATTEMPTS_MAX = 3;

type ImageRequest = Extract<CollectRequest, { op: "image" }>;
type MessageImage = NonNullable<MachineInput["images"]>[number];
/** 共有ディレクトリに書く 1 枚 */
export type ImageFile = Pick<ImageRequest, "number" | "extension" | "body">;

const EXTENSIONS: Readonly<Record<MessageImage["type"], ImageRequest["extension"]>> = { "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" };

/** 求めたものと違う画像。取り直しても変わらない */
class WrongImage extends Error {}

async function fetchImage({ url, bytes, sha256, type }: MessageImage, signal: AbortSignal | undefined): Promise<Buffer> {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  // eslint-disable-next-line no-restricted-globals -- 期限付きの取り出し先から取る。再送の方針は自分で持つ（取り直しは、新しい取り出し先を受け取ってから）
  const response = await fetch(url, { redirect: "error", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]) });
  if (!response.ok) throw new Error(`画像を取れない（状態 ${response.status}）`);
  const body = Buffer.from(await response.arrayBuffer());
  const found = (await fileTypeFromBuffer(body))?.mime;
  // 動く PNG も、PNG として読める
  const mime = found === "image/apng" ? "image/png" : found;
  if (body.length !== bytes || createHash("sha256").update(body).digest("hex") !== sha256 || mime !== type) throw new WrongImage("求めた画像と違う");
  return body;
}

type Entry = { status: "loading" | "retry" | "failed"; attempts: number; from: MachineInput["images"] } | { status: "ready"; paths: readonly string[] };

/** 文ごとの画像の受け取り。終わりは待たず、会話の送信を止めない。終わるたびに `onSettled` を呼ぶ */
export function createMessageImages(deps: {
  /** 1 枚を会話の共有ディレクトリに書き、コンテナの中の絶対パスを返す。書けなければ null */
  readonly place: (input: MachineInput, image: ImageFile) => Promise<string | null>;
  /** `retry` は、新しい取り出し先を受け取り直してほしいとき */
  readonly onSettled: (result: "ready" | "retry" | "failed", input: MachineInput) => void;
  readonly signal?: AbortSignal;
}) {
  const entries = new Map<string, Entry>();

  const load = async (input: MachineInput, images: readonly MessageImage[]): Promise<readonly string[]> => {
    const paths: string[] = [];
    for (const [i, image] of images.entries()) {
      const body = await fetchImage(image, deps.signal);
      const path = await deps.place(input, { number: i + 1, extension: EXTENSIONS[image.type], body: body.toString("base64") });
      if (path === null) throw new Error("画像を書けない");
      paths.push(path);
    }
    return paths;
  };

  return {
    /** 文に添える画像のパス。画像の無い文は空、まだそろっていなければ取り始めて null */
    pathsFor: (input: MachineInput): readonly string[] | null => {
      const { images, input_id } = input;
      if (images === undefined) return [];
      const known = entries.get(input_id);
      if (known?.status === "ready") return known.paths;
      // 取り直すのは、新しい取り出し先を受け取ってから
      if (known !== undefined && (known.status !== "retry" || known.from === images)) return null;
      const attempts = (known?.attempts ?? 0) + 1;
      const loading: Entry = { status: "loading", attempts, from: images };
      entries.set(input_id, loading);
      const settle = (entry: Entry & { status: "ready" | "retry" | "failed" }): void => {
        // 待つ間に片付けた文には、何もしない
        if (entries.get(input_id) !== loading) return;
        entries.set(input_id, entry);
        deps.onSettled(entry.status, input);
      };
      void load(input, images).then(
        (paths) => settle({ status: "ready", paths }),
        (error: unknown) => settle({ status: error instanceof WrongImage || attempts >= ATTEMPTS_MAX ? "failed" : "retry", attempts, from: images }),
      );
      return null;
    },
    /** 画像を渡せないと決まった文か */
    failed: (inputId: string): boolean => entries.get(inputId)?.status === "failed",
    forget: (inputId: string): void => void entries.delete(inputId),
  };
}

// ---- 収集コンテナと開発コンテナの中 ----

const isDirectory = async (path: string): Promise<boolean> => (await lstat(path).catch(() => null))?.isDirectory() === true;

/** 共有ディレクトリに画像を書き、その絶対パスを返す。置き場がリンクなら書かずに null。`ownerDir` と同じ利用者の持ち物にする */
export async function putImage(relayDir: string, ownerDir: string, inputId: string, { number, extension, body }: ImageFile): Promise<string | null> {
  const { uid, gid } = await lstat(ownerDir);
  // 収集コンテナは root で書くので、会話の Claude Code の利用者が読めるようにする
  const give = (path: string): Promise<void> => lchown(path, uid, gid).catch(() => undefined);
  const dir = join(relayDir, IMAGES_DIR, inputId);
  for (const path of [join(relayDir, IMAGES_DIR), dir]) {
    try {
      await mkdir(path, { mode: 0o700 });
      await give(path);
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
    if (!(await isDirectory(path))) return null;
  }
  const path = join(dir, `${number}.${extension}`);
  await writeFileAtomic(path, Buffer.from(body, "base64"), 0o600);
  await give(path);
  return path;
}

/** 書いてから 7 日を過ぎた画像を、入力ごとに消す。リンクはたどらない */
export async function pruneImages(relayDir: string, nowMs: number): Promise<void> {
  const root = join(relayDir, IMAGES_DIR);
  if (!(await isDirectory(root))) return;
  for (const name of await readdir(root)) {
    const info = await lstat(join(root, name)).catch(() => null);
    if (info !== null && info.mtimeMs < nowMs - KEEP_MS) await rm(join(root, name), { recursive: true, force: true });
  }
}
