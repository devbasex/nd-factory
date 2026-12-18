import { useEffect, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { formatNumber } from "../../i18n/format.ts";
import type { ImageRef } from "../../transcript/types.ts";

// 会話の中の画像（docs/nd-factory/detail/local-conversation.md の「異常系」）。押すまで読まず、描いてよい 4 つの種類だけを `<img>` で出す。
// SVG は外の資源を読める形を持つので、描かない

/** 画像の中身を Worker から受ける（`useTranscript` が作る） */
export type ImageLoader = { load(ref: ImageRef): Promise<Blob> };

const DRAWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** テストが使う @internal */
export function isDrawableImage(mediaType: string): boolean {
  return DRAWABLE.has(mediaType.toLowerCase());
}

type Shown = { status: "idle" } | { status: "loading" } | { status: "failed" } | { status: "shown"; url: string };

// name は、開くボタンに出す画像の名前（「画像 1」など）
export function ImageView({ image, images, name }: { image: ImageRef; images: ImageLoader; name?: string }) {
  const { t, locale } = useI18n();
  const [shown, setShown] = useState<Shown>({ status: "idle" });
  const [full, setFull] = useState(false);
  const url = shown.status === "shown" ? shown.url : null;

  // 単位が画面から外れたとき（と別の画像に替わったとき）に URL を外す
  useEffect(() => {
    if (url === null) return;
    return () => URL.revokeObjectURL(url);
  }, [url]);

  const type = image.mediaType;
  const label = t("local.render.image", { type, size: `${formatNumber(Math.ceil(image.bytes / 1024), locale)} KB` });
  if (!isDrawableImage(type)) {
    return <p className="nd-note">{t("local.render.imageSkipped", { type })}</p>;
  }

  const show = () => {
    setShown({ status: "loading" });
    images.load(image).then(
      (blob) => setShown({ status: "shown", url: URL.createObjectURL(blob) }),
      () => setShown({ status: "failed" }),
    );
  };

  return (
    <div className="nd-image" data-state={shown.status}>
      <p className="nd-note">{label}</p>
      {shown.status === "shown" ? (
        <button type="button" className="nd-image-button" data-full={full} aria-pressed={full} onClick={() => setFull(!full)}>
          <img src={shown.url} alt={t("local.render.imageAlt")} onError={() => setShown({ status: "failed" })} />
        </button>
      ) : (
        <button type="button" disabled={shown.status === "loading"} onClick={show}>
          {name ?? t("local.render.imageShow")}
        </button>
      )}
      {shown.status === "failed" ? (
        <p role="alert" className="nd-error">
          {t("local.render.imageFailed")}
        </p>
      ) : null}
    </div>
  );
}
