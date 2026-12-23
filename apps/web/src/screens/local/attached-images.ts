import { type InputImage, INPUT_IMAGE_BYTES_MAX, INPUT_IMAGE_EDGE_MAX, INPUT_IMAGE_TYPES, INPUT_IMAGES_BYTES_MAX, INPUT_IMAGES_MAX, isWithinImagesTotal } from "@nd-factory/contracts/rows/local";
import type { OneItem, ScreenIo } from "../../app/operations.ts";
import type { MessageKey } from "../../i18n/translate.ts";

// 会話の文に添える画像の、送る前の検査と、一時置き場への送信（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）。上限の値は契約だけに置く

/** 送れない画像と、その理由 */
export type ImageProblem = { name: string; key: MessageKey };

const MB = 1024 * 1024;
/** 理由の文言に差し込む上限 */
export const IMAGE_LIMITS = { size: INPUT_IMAGE_BYTES_MAX / MB, total: INPUT_IMAGES_BYTES_MAX / MB, count: INPUT_IMAGES_MAX, edge: INPUT_IMAGE_EDGE_MAX };

const isImageType = (type: string): type is InputImage["type"] => (INPUT_IMAGE_TYPES as readonly string[]).includes(type);

// 1 枚だけを見て分かる、送れない理由。無ければ null
async function problemOf(file: File): Promise<MessageKey | null> {
  if (!isImageType(file.type)) return "local.message.image.type";
  if (file.size > INPUT_IMAGE_BYTES_MAX) return "local.message.image.tooLarge";
  const drawn = await createImageBitmap(file).catch(() => null);
  if (drawn === null) return "local.message.image.unreadable";
  const { width, height } = drawn;
  drawn.close();
  return Math.max(width, height) > INPUT_IMAGE_EDGE_MAX ? "local.message.image.tooWide" : null;
}

/** 添える画像を選び分ける。current は読み終えた時点の今の画像で、枚数と合計は、今の画像に足して数える */
export async function pickImages(files: readonly File[], current: () => readonly File[]): Promise<{ images: readonly File[]; problems: readonly ImageProblem[] }> {
  const checked = await Promise.all(files.map(async (file) => ({ file, key: await problemOf(file) })));
  const images = [...current()];
  const problems: ImageProblem[] = [];
  for (const { file, key } of checked) {
    const total = [...images, file].map(({ size }) => ({ bytes: size }));
    const problem = key ?? (total.length > INPUT_IMAGES_MAX ? "local.message.image.tooMany" : isWithinImagesTotal(total) ? null : "local.message.image.totalTooLarge");
    if (problem === null) images.push(file);
    else problems.push({ name: file.name, key: problem });
  }
  return { images, problems };
}

/** 送り先を求めるときに渡す、画像の種類・大きさ・SHA-256 */
export const imageFactsOf = async (files: readonly File[]): Promise<{ type: string; bytes: number; sha256: string }[]> =>
  await Promise.all(
    files.map(async (file) => {
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
      return { type: file.type, bytes: file.size, sha256: [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("") };
    }),
  );

type ImageTarget = OneItem<"local_input_images.create">["images"][number];

/** 画像を、求めた送り先へ直に送る。どれか 1 枚でも送れなければ投げる */
export async function uploadImages(postForm: ScreenIo["postForm"], targets: readonly ImageTarget[], files: readonly File[]): Promise<void> {
  if (postForm === undefined || targets.length !== files.length) throw new Error("画像を送れない");
  const sent = await Promise.all(
    targets.map(({ url, fields }, i) => {
      const form = new FormData();
      for (const { name, value } of fields) form.append(name, value);
      // S3 は file より後の欄を読まない
      form.append("file", files[i]!);
      return postForm(url, form);
    }),
  );
  if (sent.includes(false)) throw new Error("画像を送れない");
}
