import type { AreaJobs } from "@nd-factory/contracts/runtime-channel";
import type { SessionLinkItem, SessionLinkTarget } from "@nd-factory/contracts/runtime-channel/editor";
import type { SessionJobsDeps, UnknownResults } from "./area.ts";
import { openBrowserLink, openFilesLink } from "./line-links.ts";
import { LinkEndpointError, type LinkOutput, type LinkWork } from "./link-streams.ts";
import { openTerminalLink } from "./terminal-link.ts";

// エディターの範囲の仕事。セッションのつなぎ（docs/nd-factory/detail/session-editor.md の「本体とコンテナの分け方」）を、ID ごとに持つ。
// 通り道は要求と応答だけなので、本体へ返す項目は溜めておき、本体が続きを頼むたびに渡す

/** 溜まった項目がこの長さ（base64 の字数）を超えたら、シェルの出力を読むのを止める。値の理由は docs/nd-factory/terminal-panel.md の「先に溜める出力の上限」 */
const BUSY_CHARS = 32 * 1024;
/** 1 回に渡す項目の長さの目安。1 件で超えるものは、その 1 件だけを渡す */
const RECEIVE_CHARS = 8 * 1024 * 1024;
/** 項目が来るのを待つ長さ。本体が仕事 1 つを待つ長さより短くする */
const RECEIVE_WAIT_MS = 60_000;

type LinkState = {
  readonly items: SessionLinkItem[];
  chars: number;
  end: { readonly code: number | null } | null;
  /** 待っている本体を起こす */
  wake: () => void;
};

export function createJobs({ operate }: SessionJobsDeps): AreaJobs<"editor"> {
  const links = new Map<number, LinkState & { readonly work: LinkWork }>();

  const openWork = async (target: SessionLinkTarget, out: LinkOutput): Promise<LinkWork> => {
    switch (target.kind) {
      case "files":
        return await openFilesLink(operate, target, out);
      case "browser":
        return await openBrowserLink(operate, target, out);
      case "terminal":
        return await openTerminalLink(operate, target, out);
    }
  };
  const take = (link: LinkState): SessionLinkItem[] => {
    let [count, chars] = [0, 0];
    for (const { data } of link.items) {
      if (count > 0 && chars + data.length > RECEIVE_CHARS) break;
      count += 1;
      chars += data.length;
    }
    link.chars -= chars;
    return link.items.splice(0, count);
  };

  return {
    session_link_open: async ({ link_id, target }) => {
      const link: LinkState = { items: [], chars: 0, end: null, wake: () => undefined };
      const out: LinkOutput = {
        push: (item) => {
          link.items.push(item);
          link.chars += item.data.length;
          link.wake();
        },
        busy: () => link.chars > BUSY_CHARS,
        discard: () => {
          link.items.length = 0;
          link.chars = 0;
        },
        end: (code) => {
          link.end ??= { code };
          link.wake();
        },
      };
      try {
        links.set(link_id, Object.assign(link, { work: await openWork(target, out) }));
      } catch (error) {
        return { error: error instanceof LinkEndpointError ? "endpoint" : "failed" };
      }
      return { error: null };
    },
    session_link_send: async ({ link_id, item }) => {
      links.get(link_id)?.work.receive(item);
      return null;
    },
    session_link_receive: async ({ link_id }) => {
      const link = links.get(link_id);
      if (link === undefined) return { items: [], end: { code: null } };
      if (link.items.length === 0 && link.end === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, RECEIVE_WAIT_MS).unref();
          link.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      const items = take(link);
      return { items, end: link.items.length === 0 ? link.end : null };
    },
    session_link_close: async ({ link_id }) => {
      const link = links.get(link_id);
      links.delete(link_id);
      if (link === undefined) return { clean: true };
      link.end ??= { code: null };
      link.wake();
      return await link.work.close().then(
        () => ({ clean: true }),
        () => ({ clean: false }),
      );
    },
  };
}

// 本体の中の実装でやり直さない仕事は無い。つなぎは開いた側だけが持つので、どちらに頼むかは ../session-links.ts が決める
export const UNKNOWN_RESULTS: UnknownResults<"editor"> = {};
