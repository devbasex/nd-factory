// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 画像の一時置き場への署名と、大きさを見る・写す・消す呼び出し（#1045。横断の部品に S3 の呼び出しは無い）
import { CopyObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, type S3Client, S3ServiceException } from "@aws-sdk/client-s3";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 同上
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- 同上
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { type InputImage, isWithinImagesTotal, type LocalInputRow } from "@nd-factory/contracts/rows/local";
import type { Handler, HandlerOutput } from "@nd-factory/core/dispatch";
import { newId } from "@nd-factory/core/ids";
import { record } from "../machines/registry.ts";
import { checkImageSession, isHeldLong } from "./inputs.ts";
import type { LocalDeps } from "./index.ts";

// 会話の文に添える画像の一時置き場（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。
// フロントは期限付きの送り先へ直に送り、nd ランタイムは期限付きの取り出し先から取る。署名した URL・画像の中身・ファイル名はログに出さない

/** 送り先と取り出し先の期限（秒） */
const UPLOAD_SECONDS = 300;
const DOWNLOAD_SECONDS = 600;
/** 送るときに SHA-256 を添えるメタデータの名前。手元の入力を作るときに読む */
const SHA256_META = "sha256";

type ImageFacts = Pick<InputImage, "type" | "bytes" | "sha256">;

export type ImageStore = {
  /** 種類・大きさ・SHA-256 がどれも同じ画像だけを置ける送り先 */
  uploadTarget(key: string, facts: ImageFacts): Promise<{ readonly url: string; readonly fields: Readonly<Record<string, string>> }>;
  downloadUrl(key: string): Promise<string>;
  /** 置いてある画像。無ければ null */
  find(key: string): Promise<{ readonly type: string; readonly bytes: number; readonly sha256: string } | null>;
  /** 置いてある画像を写す。同じキーへ写すと、置いた日時が今になる（ライフサイクルが消すまでの日数を数え直す） */
  copy(from: string, to: string, facts: Pick<ImageFacts, "type" | "sha256">): Promise<void>;
  remove(key: string): Promise<void>;
};

export function createImageStore(client: S3Client, bucket: string): ImageStore {
  return {
    uploadTarget: async (Key, { type, bytes, sha256 }) =>
      await createPresignedPost(client, {
        Bucket: bucket,
        Key,
        Expires: UPLOAD_SECONDS,
        // Fields に入れた値は、ちょうど同じであることが条件に入る
        Fields: { "Content-Type": type, [`x-amz-meta-${SHA256_META}`]: sha256 },
        Conditions: [["content-length-range", bytes, bytes]],
      }),
    downloadUrl: async (Key) => await getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key }), { expiresIn: DOWNLOAD_SECONDS }),
    find: async (Key) => {
      try {
        const { ContentType, ContentLength, Metadata } = await client.send(new HeadObjectCommand({ Bucket: bucket, Key }));
        return { type: ContentType ?? "", bytes: ContentLength ?? 0, sha256: Metadata?.[SHA256_META] ?? "" };
      } catch (error) {
        // バケットの一覧を読む権限が無いので、無いオブジェクトは 403 になる
        if (error instanceof S3ServiceException && [403, 404].includes(error.$metadata.httpStatusCode ?? 0)) return null;
        throw error;
      }
    },
    // メタデータを置き換えないと、同じキーへ写せない
    copy: async (from, Key, { type, sha256 }) =>
      void (await client.send(new CopyObjectCommand({ Bucket: bucket, Key, CopySource: `${bucket}/${from}`, MetadataDirective: "REPLACE", ContentType: type, Metadata: { [SHA256_META]: sha256 } }))),
    remove: async (Key) => void (await client.send(new DeleteObjectCommand({ Bucket: bucket, Key }))),
  };
}

const keyOf = (machineId: string, imageId: string): string => `${machineId}/${imageId}`;
// 一時停止の間に待たせる文の画像の写しのキー。ライフサイクルは頭の `held/` で見分けて、文の期限（30 日）まで残す（infra/lib/app-stack.ts の addInputImages）
const heldKeyOf = (machineId: string, imageId: string): string => `held/${keyOf(machineId, imageId)}`;

/** 画像の送り先を作る。会話へ文を送れるときだけ受ける */
export function localInputImagesCreateHandler(deps: LocalDeps): Handler {
  return async (item, ctx): Promise<HandlerOutput> => {
    const images = record(item)["images"] as ImageFacts[];
    if (!isWithinImagesTotal(images)) return { result: { ok: false, status: 400, reason: "item_invalid" }, writes: [] };
    const checked = await checkImageSession(deps, item, ctx);
    if (!checked.ok) return { result: checked.result, writes: [] };
    const expiresAt = new Date(ctx.clock.epochMs() + UPLOAD_SECONDS * 1000).toISOString();
    const targets = await Promise.all(
      images.map(async (facts) => {
        const imageId = newId("img", ctx.clock);
        const { url, fields } = await checked.store.uploadTarget(keyOf(checked.machine.machine_id, imageId), facts);
        return { image_id: imageId, url, fields: Object.entries(fields).map(([name, value]) => ({ name, value })), expires_at: expiresAt };
      }),
    );
    return { result: { ok: true, item: { images: targets } }, writes: [] };
  };
}

/**
 * 文に添える画像を、置き場で確かめて行の形にする。キーはマシンごとなので、ほかの人とほかのマシンの画像は見つからない。
 * 置き場に無い・大きさか種類が上限を外れる・ほかの入力が使った（`used`）ものがあれば null
 */
export async function imagesForInput(store: ImageStore, machineId: string, imageIds: readonly string[], used: ReadonlySet<string>): Promise<InputImage[] | null> {
  if (new Set(imageIds).size !== imageIds.length || imageIds.some((id) => used.has(id))) return null;
  const found = await Promise.all(imageIds.map(async (id) => ({ image_id: id, facts: await store.find(keyOf(machineId, id)) })));
  const images = found.flatMap(({ image_id, facts }) => (facts === null ? [] : [{ image_id, ...facts } as InputImage]));
  return images.length === imageIds.length && isWithinImagesTotal(images) ? images : null;
}

type ImagesOfInput = Pick<LocalInputRow, "machine_id" | "images">;

/** 一時停止の間に待たせる文の画像を、文の期限まで残る写しにする。写しがもうあれば、残す日数を数え直す。元の画像は、渡した取り出し先が使えるように残す */
export async function holdImages(store: ImageStore, { machine_id, images = [] }: ImagesOfInput): Promise<void> {
  await Promise.all(
    images.map(async (image) => {
      const held = heldKeyOf(machine_id, image.image_id);
      const from = await firstPlaced(store, [held, keyOf(machine_id, image.image_id)]);
      // もう無い画像は残せない。文を待たせることと一時停止は止めない
      if (from !== null) await store.copy(from, held, image);
    }),
  );
}

const firstPlaced = async (store: ImageStore, keys: readonly string[]): Promise<string | null> => {
  for (const key of keys) if ((await store.find(key)) !== null) return key;
  return null;
};

/** nd ランタイムへ渡す画像。期限付きの取り出し先を付ける。一時停止で期限を延ばした文は、写しがあればそこから渡す */
export const imagesForMachine = async (store: ImageStore, row: LocalInputRow): Promise<NonNullable<MachineInput["images"]>> =>
  await Promise.all(
    (row.images ?? []).map(async (image) => {
      const key = keyOf(row.machine_id, image.image_id);
      const held = isHeldLong(row) ? await firstPlaced(store, [heldKeyOf(row.machine_id, image.image_id)]) : null;
      return { ...image, url: await store.downloadUrl(held ?? key) };
    }),
  );

/** 終わった入力の画像を置き場から消す。一時停止の間の写しも消す。消しそこねたものは、バケットのライフサイクルが消す */
export async function removeImages(store: ImageStore | undefined, rows: readonly ImagesOfInput[]): Promise<void> {
  const keys = rows.flatMap((row) => (row.images ?? []).flatMap(({ image_id }) => [keyOf(row.machine_id, image_id), heldKeyOf(row.machine_id, image_id)]));
  if (keys.length === 0) return;
  if (store === undefined) throw new Error("画像の一時置き場の設定が無い");
  await Promise.all(keys.map((key) => store.remove(key)));
}
