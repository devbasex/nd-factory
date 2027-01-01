import type { MessageFeature } from "@nd-factory/contracts/feature-flags";
import type { SessionCommands } from "@nd-factory/contracts/session-commands";
import { type FormEvent, type RefObject, useRef } from "react";
import { flushSync } from "react-dom";
import { useUnsaved } from "../../ui/draft.ts";
import { type ElementStore, messageWith, NO_ELEMENTS } from "./attached-elements.ts";
import { type CommandMenu, useCommandMenu } from "./command-menu.tsx";
import { type ComposerDraft, type ComposerProblem, type DraftOptions, useComposerDraft, useComposerProblem } from "./composer-draft.ts";
import { type Attachments, useAttachments } from "./image-attachments.tsx";
import { browserRecognizer, type RecognizerMaker } from "./voice-input.ts";
import { useVoice, type Voice } from "./voice-input-view.tsx";

// 会話の入力欄（message-composer.tsx）で書いている途中のもの。文・画像・要素・音声入力・命令の候補を 1 つにまとめ、送る・欄へ戻す

type WritingOptions = Omit<DraftOptions, "box"> & {
  online: boolean;
  takesImages: boolean;
  attached?: ElementStore;
  recognizer?: RecognizerMaker;
  commands?: SessionCommands | null;
  /** 命令の候補に入らなかった Skill の残りの数。切っていないか、数が届いていなければ undefined */
  skillsRemaining?: number | undefined;
  send(text: string, images: readonly File[], onFailed: () => void, feature?: MessageFeature): void;
};

export type Writing = {
  box: RefObject<HTMLTextAreaElement | null>;
  draft: ComposerDraft;
  attachments: Attachments;
  attached: ElementStore;
  voice: Voice;
  menu: CommandMenu;
  /** 命令の候補を出せる会話か */
  hasCommands: boolean;
  /** 命令の候補に入らなかった Skill の残りの数 */
  skillsRemaining: number | undefined;
  /** 送れない文の案内。無ければ null */
  error: ComposerProblem | null;
  /** 送るボタンを押せるか。つながりは見ない */
  sendable: boolean;
  focusField(): void;
  /** 取り消した文と画像を、書きかけの文を消さずに、その後ろへ戻す */
  putBack(text: string, images: readonly File[]): void;
  submit(event: FormEvent): void;
};

export function useWriting({ online, takesImages, attached = NO_ELEMENTS, recognizer = browserRecognizer(), commands = null, skillsRemaining, send, ...options }: WritingOptions): Writing {
  const { busy } = options;
  const box = useRef<HTMLTextAreaElement>(null);
  const attachments = useAttachments();
  const { images } = attachments;
  const { elements } = attached;
  // 画像を受け取れない版の nd ランタイムには送らず、更新されるまで文と画像を欄に残す
  const isImageHeld = images.length > 0 && !takesImages;
  // 画像は端末に残さないので、添えている間は読み直しで捨てない
  useUnsaved(images.length > 0);
  const draft = useComposerDraft({ box, ...options });
  const { text } = draft;
  // 話した文字は欄に入れるだけで、送るのは人である（voice-input.md の「送り方」）
  const voice = useVoice({ make: recognizer, text, setText: draft.setText, box, online });
  const { error, check } = useComposerProblem(text, images, elements);
  const focusField = () => box.current?.focus({ preventScroll: true });
  // 選んだ命令を欄に入れ、続けて引数を書けるよう、カーソルを後ろに置く
  const menu = useCommandMenu(text, commands, skillsRemaining, (next) => {
    flushSync(() => draft.replace(next));
    box.current?.setSelectionRange(next.length, next.length);
    focusField();
  });
  const putBack = (returned: string, files: readonly File[]) => {
    if (returned.trim() !== "") draft.append(returned);
    attachments.add(files);
    focusField();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    // Enter はボタンを通らないので、押せない間はここで止める
    // 録音中の Enter では送らない
    if (!online || busy || attachments.checking || isImageHeld || voice.recording) return;
    voice.clear();
    if (!check()) return;
    // 押した時点で欄を空にする
    draft.settle();
    attachments.clear();
    attached.put(() => []);
    send(messageWith(text, elements), images, () => {
      putBack(text, images);
      attached.put((last) => [...elements, ...last]);
    }, elements.length > 0 ? "element_pick" : undefined);
  };
  const empty = text.trim() === "" && (images.length === 0 || elements.length > 0);
  return { box, draft, attachments, attached, voice, menu, hasCommands: commands !== null, skillsRemaining, error, sendable: !busy && !attachments.checking && !isImageHeld && !empty, focusField, putBack, submit };
}
