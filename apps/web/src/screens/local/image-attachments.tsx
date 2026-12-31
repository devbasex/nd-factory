import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/context.ts";
import { Button } from "../../ui/button.tsx";
import { refusalNextOf } from "../shared/refusal-next.ts";
import { OpenStep } from "../shared/refusal-next-step.tsx";
import { IMAGE_LIMITS, type ImageProblem, pickImages } from "./attached-images.ts";

// 会話の入力欄に添えた画像の縮小と、送れなかった画像の理由（docs/nd-factory/detail/machine-messages.md の「会話の文に画像を添える」）

export type Attachments = {
  images: readonly File[];
  problems: readonly ImageProblem[];
  /** 選んだ画像を見ている途中。終わるまで送らない */
  checking: boolean;
  add(files: readonly File[]): void;
  remove(image: File): void;
  clear(): void;
};

export function useAttachments(): Attachments {
  const [images, setImages] = useState<readonly File[]>([]);
  const [problems, setProblems] = useState<readonly ImageProblem[]>([]);
  const [checks, setChecks] = useState(0);
  // 続けて足しても枚数と合計を数え違えないよう、今の画像を描き直しを待たずに読む
  const current = useRef<readonly File[]>([]);
  const put = (next: readonly File[]) => {
    current.current = next;
    setImages(next);
  };
  return {
    images,
    problems,
    checking: checks > 0,
    add: (files) => {
      if (files.length === 0) return;
      setChecks((count) => count + 1);
      void pickImages(files, () => current.current)
        .then((picked) => {
          put(picked.images);
          setProblems(picked.problems);
        })
        .finally(() => setChecks((count) => count - 1));
    },
    remove: (image) => {
      put(current.current.filter((each) => each !== image));
      setProblems([]);
    },
    clear: () => {
      put([]);
      setProblems([]);
    },
  };
}

function Thumbnail({ image, number, remove }: { image: File; number: number; remove: () => void }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const next = URL.createObjectURL(image);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [image]);
  return (
    <li>
      <img src={url} alt={t("local.message.image.name", { number })} title={image.name} />
      <Button onClick={remove}>
        <span aria-hidden="true">×</span>
        <span className="nd-visually-hidden">{t("local.message.image.remove", { number })}</span>
      </Button>
    </li>
  );
}

type AttachedImagesProps = {
  attachments: Attachments;
  /** この PC の nd ランタイムが画像を受け取れるか。受け取れない間も画像を残し、理由と次の一手を出す */
  takesImages: boolean;
  machineId: string | undefined;
};

export function AttachedImages({ attachments: { images, problems, remove }, takesImages, machineId }: AttachedImagesProps) {
  const { t } = useI18n();
  const next = takesImages || images.length === 0 ? null : refusalNextOf("images_unsupported", { machineId });
  return (
    <>
      {problems.length === 0 ? null : (
        <ul className="nd-image-problems nd-error" role="alert" data-part="image-problems">
          {problems.map(({ name, key }, i) => (
            <li key={i}>{t("local.message.image.problem", { name, reason: t(key, IMAGE_LIMITS) })}</li>
          ))}
        </ul>
      )}
      {next === null ? null : (
        <div className="nd-error" role="alert" data-part="images-unsupported">
          <p>{t("errors.reason.images_unsupported")}</p>
          <p>
            <OpenStep next={next} />
          </p>
        </div>
      )}
      {images.length === 0 ? null : (
        <ul className="nd-attached-images" aria-label={t("local.message.image.list")}>
          {images.map((image, i) => (
            <Thumbnail key={`${i}:${image.name}:${image.lastModified}`} image={image} number={i + 1} remove={() => remove(image)} />
          ))}
        </ul>
      )}
    </>
  );
}
