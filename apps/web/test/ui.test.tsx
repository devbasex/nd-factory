import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionResult } from "../src/ui/action-result.tsx";
import { AppFrame } from "../src/ui/app-frame.tsx";
import { Button } from "../src/ui/button.tsx";
import { CATALOG } from "../src/ui/catalog.ts";
import { Collapsible } from "../src/ui/collapsible.tsx";
import { ConfirmDialog } from "../src/ui/confirm-dialog.tsx";
import { DataList } from "../src/ui/data-list.tsx";
import { DocumentBody, resolveLink } from "../src/ui/document-body.tsx";
import { EmptyState } from "../src/ui/empty-state.tsx";
import { ErrorNotice } from "../src/ui/error-notice.tsx";
import { Loading } from "../src/ui/loading.tsx";
import { Menu, MenuCopy, MenuGroup, MenuItem, MenuToggle } from "../src/ui/menu.tsx";
import { MoneyText } from "../src/ui/money-text.tsx";
import { OfflineBanner } from "../src/ui/offline-banner.tsx";
import { PendingBadge } from "../src/ui/pending-badge.tsx";
import { SelectField } from "../src/ui/select-field.tsx";
import { StatusBadge, TONES } from "../src/ui/status-badge.tsx";
import { TextField } from "../src/ui/text-field.tsx";
import { TimeText } from "../src/ui/time-text.tsx";
import { buttonNamed, click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
});

describe("部品のカタログ", () => {
  // jsdom の環境では import.meta.url が file: でないので、テストのファイルの置き場から辿る
  const dir = join(import.meta.dirname, "../src/ui");

  it("ディレクトリの部品のファイルと両方向で一致する", () => {
    const files = readdirSync(dir).filter((f) => f.endsWith(".tsx"));
    expect(CATALOG.map((c) => c.file).sort()).toEqual(files.sort());
    expect(CATALOG).toHaveLength(32);
    expect(new Set(CATALOG.map((c) => c.name)).size).toBe(32);
    expect(CATALOG.filter((c) => c.component.name !== c.name)).toEqual([]);
  });
});

describe("枠", () => {
  const frame = (over: Partial<Parameters<typeof AppFrame>[0]> = {}) => (
    <AppFrame view="main" teams={<p>切り替え</p>} search={<p>検索</p>} help={null} waiting={<p>入口</p>} side={<p>一覧</p>} bar={<p>帯</p>} sidePane={{ open: true, width: 270, kind: "session", setWidth: () => {}, toggle: () => {}, show: () => {} }} activity={null} newSession={null} {...over}>
      <p>本文</p>
    </AppFrame>
  );

  it("本文へ飛ぶリンク・ヘッダー・左の列・本文・下端の帯の順に置く", () => {
    const { host } = render(frame());
    expect(host.querySelector("a")?.getAttribute("href")).toBe("#main");
    // 左の列と本文は描き先（screens/frame/panel-hosts.tsx。並べ方に箱を足さない）の中に置く
    expect([...host.querySelectorAll(".nd-frame :is(.nd-skip, .nd-header, .nd-side, .nd-body, .nd-bar)")].map((e) => e.className)).toEqual(["nd-skip", "nd-header", "nd-side", "nd-body", "nd-bar"]);
    expect([...host.querySelectorAll(".nd-header [data-nav]")].map((e) => [e.getAttribute("data-nav"), e.getAttribute("href")])).toEqual([
      ["home", "/"],
      ["list", "/"],
      ["workspace", "/"],
    ]);
    expect(host.querySelector("main#main")?.textContent).toContain("本文");
    expect(render(frame({ bar: null })).host.querySelector("footer")).toBeNull();
  });

  it("ヘッダーの人のマークの後に、下端の帯の「セッション」「リポジトリ」「新しいセッション」を並べ、開いている中身だけに今いる所の印を付ける", () => {
    const { host } = render(frame({ account: <p data-part="account">アカウント</p>, newSession: <button type="button">新しいセッション</button> }), {}, "/settings");
    const header = host.querySelector(".nd-header")!;
    const nameOf = (e: Element) => e.getAttribute("data-nav") ?? e.getAttribute("data-part") ?? e.textContent;
    expect([...header.children].map((e) => (e.className === "nd-band" ? [...e.children].map(nameOf) : nameOf(e)))).toEqual(["home", "切り替え", "検索", "入口", "account", ["list", "workspace", "新しいセッション"]]);
    const current = (path: string) => [...render(frame(), {}, path).host.querySelectorAll(".nd-band [aria-current]")].map(nameOf);
    expect([current("/settings"), current("/")]).toEqual([[], ["list"]]);
  });

});

describe("押すと開く面", () => {
  it("開くまで中身を置かず、Escape と、選んだ後の close で閉じてボタンへフォーカスを戻す", () => {
    const { host } = render(
      <Menu label="開く">
        {(close) => (
          <button type="button" onClick={close}>
            選ぶ
          </button>
        )}
      </Menu>,
    );
    const button = buttonNamed(host, "開く")!;
    const open = () => button.getAttribute("aria-expanded");
    expect([open(), buttonNamed(host, "選ぶ")]).toEqual(["false", undefined]);
    click(button);
    expect(open()).toBe("true");
    click(buttonNamed(host, "選ぶ"));
    expect([open(), document.activeElement === button]).toEqual(["false", true]);
    click(button);
    buttonNamed(host, "選ぶ")!.focus();
    act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect([open(), document.activeElement === button]).toEqual(["false", true]);
  });

  describe("「⋯」の項目（#1496）", () => {
    const press = (key: string) => act(() => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    const openMenu = (items: ReactNode) => {
      const { host } = render(<Menu label="⋯">{() => items}</Menu>);
      const button = buttonNamed(host, "⋯")!;
      click(button);
      button.focus();
      return host;
    };

    it("矢印キーと Home・End で項目を移り、端では反対の端へ回る。押せない項目と切り替えにも止まる", () => {
      const host = openMenu(
        <>
          <input aria-label="欄" />
          <MenuGroup>
            <MenuToggle icon="detail" checked={false} onChange={() => {}}>
              表示
            </MenuToggle>
          </MenuGroup>
          <MenuGroup>
            <MenuItem icon="stop" reason="オフライン" onSelect={() => {}}>
              停止
            </MenuItem>
            <MenuItem icon="trash" danger onSelect={() => {}}>
              削除
            </MenuItem>
          </MenuGroup>
        </>,
      );
      const names = ["表示", "停止", "削除"];
      const focused = () => names.find((name) => (document.activeElement!.closest(".nd-menu-item")?.textContent ?? "") === name);
      const visited = ["ArrowDown", "ArrowDown", "ArrowDown", "ArrowDown", "ArrowUp", "Home", "End"].map((key) => {
        press(key);
        return focused();
      });
      expect(visited).toEqual(["表示", "停止", "削除", "表示", "削除", "表示", "削除"]);
      // 中の入力欄で押した矢印キーは、欄に任せる
      const field = host.querySelector<HTMLInputElement>('[aria-label="欄"]')!;
      field.focus();
      press("ArrowDown");
      expect(document.activeElement).toBe(field);
    });

    it("切り替えは Enter でも替わる", () => {
      const onChange = vi.fn();
      openMenu(
        <MenuGroup>
          <MenuToggle icon="detail" checked={false} onChange={onChange}>
            表示
          </MenuToggle>
        </MenuGroup>,
      );
      press("ArrowDown");
      press("Enter");
      expect(onChange.mock.calls).toEqual([[true]]);
    });

    it("理由のある項目は押しても始まらず、理由が読み上げで項目に結び付く", () => {
      const onSelect = vi.fn();
      const host = openMenu(
        <MenuGroup>
          <MenuItem icon="stop" reason="オフライン" onSelect={onSelect}>
            停止
          </MenuItem>
        </MenuGroup>,
      );
      const item = buttonNamed(host, "停止")!;
      click(item);
      expect(onSelect).not.toHaveBeenCalled();
      expect(item.getAttribute("aria-disabled")).toBe("true");
      expect(document.getElementById(item.getAttribute("aria-describedby")!)?.textContent).toBe("オフライン");
    });

    it("コピーの項目は、写した結果を項目の文字で出す", async () => {
      const writeText = vi.fn(async () => {});
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      const host = openMenu(
        <MenuGroup>
          <MenuCopy text="S12" labelKey="local.rename.copyShortId" shownKey="local.rename.copyShortIdItem" values={{ id: "S12" }} />
        </MenuGroup>,
      );
      const item = buttonNamed(host, "ID S12 をコピー")!;
      expect(item.getAttribute("aria-label")).toBe("短いセッション ID S12 をコピー");
      await act(async () => click(item));
      expect(writeText.mock.calls).toEqual([["S12"]]);
      expect(buttonNamed(host, "コピーしました")).toBeDefined();
    });
  });
});

describe("状態を出す部品", () => {
  it("ボタンは、つながりが要るのにオフラインだと押せず、理由を出す", () => {
    const onClick = vi.fn();
    const { host } = render(<Button needsConnection onClick={onClick}>送る</Button>);
    expect(buttonNamed(host, "送る")?.disabled).toBe(true);
    expect(host.textContent).toContain("オンラインになると使えます");
    click(buttonNamed(host, "送る"));
    expect(onClick).not.toHaveBeenCalled();
  });

  it.each(["empty", "notFound", "offlineNotCached"] as const)("空の状態 %s は、何が無いかと次の行き先を出す", (kind) => {
    const { host } = render(<EmptyState kind={kind} nextTo="/" />);
    expect(host.querySelector(`[data-state="${kind}"] a`)?.getAttribute("href")).toBe("/");
  });

  it("読み込み中は status で出る", () => {
    const { host } = render(<Loading />);
    expect(host.querySelector('[data-state="loading"][role="status"]')?.textContent).toContain("読み込んでいます");
  });

  it("エラーは理由の文と「もう一度」を出し、コードの文字列を出さない", () => {
    const onRetry = vi.fn();
    const { host } = render(<ErrorNotice code="http_599" onRetry={onRetry} />);
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.getAttribute("data-reason")).toBe("http_599");
    expect(alert?.textContent).toContain("処理できませんでした");
    expect(alert?.textContent).not.toContain("http_599");
    click(buttonNamed(host, "もう一度"));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(render(<ErrorNotice code="unknown" />).host.querySelector("button")).toBeNull();
  });

  it("状態のバッジは 8 つの調子を、色のほかに形の印と文言で出す", () => {
    expect(TONES).toHaveLength(8);
    const marks = TONES.map((tone) => {
      const { host } = render(<StatusBadge tone={tone} labelKey="pending.waiting" />);
      expect(host.textContent).toContain("オンラインになってから確定");
      return host.querySelector("[aria-hidden]")?.textContent;
    });
    expect(new Set(marks).size).toBe(8);
  });

  it("オフラインの帯は、つながっていて何も無ければ出ない", () => {
    expect(render(<OfflineBanner online pending={0} held={0} />).host.textContent).toBe("");
    const { host } = render(
      <OfflineBanner online={false} pending={2} held={1} lastReceivedAt="2026-01-02T03:04:00.000Z" />,
    );
    const banner = host.querySelector('[role="status"]');
    expect(banner?.textContent).toContain("オフライン");
    expect(banner?.textContent).toContain("2026/01/02");
    expect(banner?.textContent).toContain("確定待ち 2 件");
    expect(banner?.textContent).toContain("送れなかった操作が 1 件あります");
    const failed = render(<OfflineBanner online pending={0} held={0} reloadFailedAt="2026-01-02T03:04:00.000Z" />);
    expect(failed.host.textContent).toContain("読み直せませんでした");
  });

  it("拒まれた操作の知らせは、つながっていてほかに何も無くても出し、閉じられる", () => {
    const onDismiss = vi.fn();
    const notices = [{ key: 3, text: "作り物の知らせ" }];
    const { host } = render(<OfflineBanner online pending={0} held={0} notices={notices} onDismiss={onDismiss} />);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("作り物の知らせ");
    click(buttonNamed(host, "閉じる"));
    expect(onDismiss).toHaveBeenCalledWith(3);
  });

  it("確定待ちのバッジは期限を出し、押すと取り下げる", () => {
    const onWithdraw = vi.fn();
    const { host } = render(<PendingBadge deadline="2026-01-04T00:00:00.000Z" onWithdraw={onWithdraw} />);
    expect(host.textContent).toContain("オンラインになってから確定");
    expect(host.querySelector("time")?.getAttribute("datetime")).toBe("2026-01-04T00:00:00.000Z");
    click(buttonNamed(host, "取り下げる"));
    expect(onWithdraw).toHaveBeenCalledTimes(1);
    const unknown = render(<PendingBadge deadline="2026-01-04T00:00:00.000Z" unknown onWithdraw={onWithdraw} />);
    expect(unknown.host.textContent).toContain("結果未確認");
  });

  it("操作の結果は、成功を status、失敗を alert で出す", () => {
    expect(render(<ActionResult ok messageKey="pending.waiting" />).host.querySelector('[role="status"]')).not.toBeNull();
    expect(render(<ActionResult ok={false} messageKey="errors.reason.unknown" />).host.querySelector('[role="alert"]')).not.toBeNull();
  });
});

describe("中身を出す部品", () => {
  it("一覧は行を行き先へのリンクにし、0 件は空の状態にする", () => {
    const columns = [{ key: "name", label: "名前" }];
    const { host } = render(<DataList columns={columns} rows={[{ id: "1", to: "/me", cells: { name: "行1" } }]} />);
    expect(host.querySelector('li a[href="/me"]')?.textContent).toContain("行1");
    expect(render(<DataList columns={columns} rows={[]} />).host.querySelector('[data-state="empty"]')).not.toBeNull();
  });

  it("畳む節は見出しで開閉する", () => {
    const { host } = render(<Collapsible heading="終わったもの"><p>中身</p></Collapsible>);
    const toggle = buttonNamed(host, "終わったもの")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).not.toContain("中身");
    click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("中身");
  });

  it("時刻は time の datetime に UTC の値を置き、相対は 1 分ごとに描き直す", () => {
    vi.useFakeTimers();
    let now = NOW;
    const iso = "2026-01-02T23:57:00.000Z";
    const { host } = render(<TimeText iso={iso} mode="relative" />, { now: () => now });
    expect(host.querySelector("time")?.getAttribute("datetime")).toBe(iso);
    expect(host.textContent).toBe("3 分前");
    now += 60_000;
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(host.textContent).toBe("4 分前");
    expect(render(<TimeText iso={iso} mode="absolute" />).host.textContent).toContain("2026/01/02");
  });

  it("金額は通貨つきで出し、通貨の無い金額はエラーにする", () => {
    expect(render(<MoneyText amount={1200} currency="JPY" />).host.textContent).toContain("1,200");
    const { host } = render(<MoneyText amount={1200} currency={null} />);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).not.toContain("1,200");
  });

  it("入力欄は欄の上のラベルと誤りの文を結び付ける", () => {
    const { host } = render(<TextField label="名前" value="a" onChange={() => {}} errorKey="errors.reason.unknown" />);
    const input = host.querySelector("input")!;
    expect(host.querySelector("label")?.htmlFor).toBe(input.id);
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe("処理できませんでした");
  });

  describe("秘密の値の欄", () => {
    const eye = (host: HTMLElement) => host.querySelector<HTMLButtonElement>(".nd-field button")!;
    const secret = (value: string, sending = false) => <TextField label="値" value={value} onChange={() => {}} secret={{ sending }} />;

    it("目のボタンで見せて隠し、どちらの間も、ブラウザーに覚えさせず綴りの検査を切る", () => {
      const { host } = render(secret("example-value"));
      const input = host.querySelector("input")!;
      const state = () => [input.type, eye(host).getAttribute("aria-label"), input.getAttribute("autocomplete"), input.getAttribute("spellcheck"), input.value];
      const hidden = ["password", "入力した値を表示", "off", "false", "example-value"];
      expect(state()).toEqual(hidden);
      click(eye(host));
      expect(state()).toEqual(["text", "入力した値を隠す", "off", "false", "example-value"]);
      click(eye(host));
      expect(state()).toEqual(hidden);
    });

    it("押してもフォームを送らず、欄のフォーカスとカーソルの位置を保つ", () => {
      const submit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
      const { host } = render(<form onSubmit={submit}>{secret("example-value")}</form>);
      const input = host.querySelector("input")!;
      input.focus();
      input.setSelectionRange(3, 5);
      // 押し始めの既定の動き（フォーカスを移す）を止めている
      expect(eye(host).dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }))).toBe(false);
      click(eye(host));
      expect(input.type).toBe("text");
      expect(document.activeElement).toBe(input);
      expect([input.selectionStart, input.selectionEnd]).toEqual([3, 5]);
      expect(submit).not.toHaveBeenCalled();
    });

    it("送り始めたら伏せ、送り終えて値が残っても伏せたままにする", () => {
      const { host, rerender } = render(secret("example-value"));
      click(eye(host));
      rerender(secret("example-value", true));
      expect(host.querySelector("input")!.type).toBe("password");
      rerender(secret("example-value"));
      expect(host.querySelector("input")!.type).toBe("password");
    });

    it("伏せる欄を TextField の外に直に書いていない", () => {
      const src = join(import.meta.dirname, "../src");
      const direct = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && /["'`]password["'`]/.test(readFileSync(join(src, file), "utf8")));
      expect(direct).toEqual([join("ui", "text-field.tsx")]);
    });
  });

  it("選択の欄はラベルと選択肢を持ち、押せなくできる", () => {
    const { host } = render(
      <SelectField label="言語" value="ja" options={[{ value: "ja", label: "日本語" }]} onChange={() => {}} disabled />,
    );
    const select = host.querySelector("select")!;
    expect(select.disabled).toBe(true);
    expect(host.querySelector("label")?.htmlFor).toBe(select.id);
    expect(select.options).toHaveLength(1);
  });
});

describe("確認のダイアログ", () => {
  const props = { title: "取り消す", body: "2 本のレーンが止まります", confirmLabel: "スプリントを取り消す", reason: "lost" } as const;
  const key = (target: Element, name: string, shiftKey = false) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true, cancelable: true }));
    });

  it("元に戻せない理由の無い確認と、一覧に無い理由は、型の検査で落ちる", () => {
    const { reason: _reason, ...rest } = props;
    const given = { ...rest, open: true, onClose: () => {} };
    // @ts-expect-error 理由が無い
    const none = <ConfirmDialog {...given} />;
    // @ts-expect-error 一覧に無い理由
    const unknown = <ConfirmDialog {...given} reason="なんとなく" />;
    expect([none, unknown]).toHaveLength(2);
  });

  it("確定のボタンに操作の名前を出し、Esc では確定せずに閉じる", () => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    const { host } = render(<ConfirmDialog {...props} open onConfirm={onConfirm} onClose={onClose} />);
    expect(host.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    expect(buttonNamed(host, props.confirmLabel)).toBeDefined();
    key(buttonNamed(host, props.confirmLabel)!, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    click(buttonNamed(host, props.confirmLabel));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("Tab の末尾から先頭へ、先頭の Shift+Tab から末尾へ戻る", () => {
    const { host } = render(<ConfirmDialog {...props} open onConfirm={() => {}} onClose={() => {}} />);
    const first = buttonNamed(host, "キャンセル")!;
    const last = buttonNamed(host, props.confirmLabel)!;
    last.focus();
    key(last, "Tab");
    expect(document.activeElement).toBe(first);
    key(first, "Tab", true);
    expect(document.activeElement).toBe(last);
  });

  it.each([
    ["1 行の入力欄", <input key="field" data-first="" />],
    ["選択の欄", <select key="field" data-first="" />],
    ["複数行の入力欄", <textarea key="field" data-first="" />],
  ])("開くと、最初の%sにフォーカスする", (_name, field) => {
    const { host } = render(
      <ConfirmDialog {...props} open onConfirm={() => {}} onClose={() => {}}>
        <input type="checkbox" />
        <button type="button">候補</button>
        {field}
        <textarea />
      </ConfirmDialog>,
    );
    expect(document.activeElement).toBe(host.querySelector("[data-first]"));
  });

  describe("開いた後に、読み終えた欄が前に増えたとき", () => {
    const dialog = (loaded: boolean) => (
      <ConfirmDialog {...props} open onConfirm={() => {}} onClose={() => {}}>
        {loaded ? <select /> : null}
        <input key="name" />
      </ConfirmDialog>
    );

    it("操作を始める前なら、増えた最初の欄へフォーカスを移す", () => {
      const { host, rerender } = render(dialog(false));
      expect(document.activeElement).toBe(host.querySelector("input"));
      rerender(dialog(true));
      expect(document.activeElement).toBe(host.querySelector("select"));
    });

    it.each([
      ["キーを押した", (field: HTMLElement) => key(field, "a")],
      ["欄を押した", (field: HTMLElement) => act(() => void field.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })))],
      ["値を書いた", (field: HTMLElement) => typeInto(field, "来期")],
    ])("%s後なら、フォーカスを動かさない", (_name, touch) => {
      const { host, rerender } = render(dialog(false));
      const field = host.querySelector("input")!;
      touch(field);
      rerender(dialog(true));
      expect(document.activeElement).toBe(field);
    });
  });

  it("入力欄が無ければ、開くと「やめる」にフォーカスする", () => {
    const { host } = render(
      <ConfirmDialog {...props} open onConfirm={() => {}} onClose={() => {}}>
        <input type="checkbox" />
      </ConfirmDialog>,
    );
    expect(document.activeElement).toBe(buttonNamed(host, "キャンセル"));
  });

  it("先頭が選択の欄でも、Shift+Tab で末尾へ回り、Tab で戻る", () => {
    const { host } = render(
      <ConfirmDialog {...props} open onConfirm={() => {}} onClose={() => {}}>
        <select />
      </ConfirmDialog>,
    );
    const select = host.querySelector("select")!;
    const last = buttonNamed(host, props.confirmLabel)!;
    key(select, "Tab", true);
    expect(document.activeElement).toBe(last);
    key(last, "Tab");
    expect(document.activeElement).toBe(select);
  });

  it("閉じていれば何も出さない", () => {
    const { host } = render(<ConfirmDialog {...props} open={false} onConfirm={() => {}} onClose={() => {}} />);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("資料の本文", () => {
  const body = (markdown: string) => render(<DocumentBody markdown={markdown} />).host;

  it("段落・見出し・箇条・引用・強調を出し、表とコードは横に送れる箱に入れる", () => {
    const host = body("# 見出し\n\n本文の **強い** *弱い* `x`\n\n- 箇条\n\n1. 番号\n\n> 引用\n\n| a |\n| - |\n| 1 |\n\n```\ncode\n```\n");
    for (const tag of ["h2", "p", "strong", "em", "code", "ul li", "ol li", "blockquote", "th", "td"]) {
      expect(host.querySelector(tag), tag).not.toBeNull();
    }
    expect(host.querySelector(".nd-scroll table")).not.toBeNull();
    expect(host.querySelector(".nd-scroll pre")).not.toBeNull();
  });

  // 番号は li に出ないので、ol の開始番号（省けば 1）を最初の項目の番号として読む
  const starts = (host: HTMLElement) => [...host.querySelectorAll("ol")].map((ol) => ol.start);

  it.each([
    ["3. 三つ目\n4. 四つ目", 3],
    ["1. 一つ目\n2. 二つ目", 1],
    ["0. 準備\n1. 一つ目", 0],
  ])("番号付きリスト %j は、書いた番号から始まる", (markdown, first) => {
    expect(starts(body(markdown))).toEqual([first]);
  });

  it("コードブロックと段落で分かれた番号付きリストは、番号が続く", () => {
    const host = body("1. 一つ目\n\n```\ncode\n```\n\n2. 二つ目\n\n間の段落\n\n3. 三つ目");
    expect(starts(host)).toEqual([1, 2, 3]);
  });

  describe("チェックリスト", () => {
    const marks = (host: HTMLElement) => [...host.querySelectorAll("li")].map((li) => [...li.querySelectorAll("input")].map((mark) => [mark.checked, mark.getAttribute("aria-label")]));

    it("済みと未済の項目に、読み上げでも分かる印を付け、ただの箇条には付けない", () => {
      const host = body("- [x] 済み\n- [ ] 残り\n- ただの箇条");
      expect(marks(host)).toEqual([[[true, "完了"]], [[false, "未完了"]], []]);
      expect([...host.querySelectorAll("li")].map((li) => li.textContent?.trim())).toEqual(["済み", "残り", "ただの箇条"]);
    });

    it("印を押しても、済み・未済が変わらない", () => {
      const host = body("- [x] 済み\n- [ ] 残り");
      for (const mark of host.querySelectorAll("input")) click(mark);
      expect(marks(host)).toEqual([[[true, "完了"]], [[false, "未完了"]]]);
    });

    it("項目の中の入れ子のリストも残す", () => {
      expect(marks(body("- [ ] 親\n  - [x] 子"))).toEqual([[[false, "未完了"], [true, "完了"]], [[true, "完了"]]]);
    });
  });

  it("HTML と画像と許さない行き先を要素にしない", () => {
    const host = body(
      '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n[js](javascript:alert(1)) [http](http://example.com) [rel](//example.com/x) [out](/nowhere) ![代わりの文](https://example.com/a.png)',
    );
    expect(host.querySelector("script, img, a")).toBeNull();
    expect(host.textContent).toContain("js");
    expect(host.textContent).toContain("代わりの文");
  });

  it("既定の決まりでは GitHub とルートマップの path は押せる", () => {
    const host = body("[外](https://github.com/acme/repo) [内](/approvals)");
    const hrefs = [...host.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual(["https://github.com/acme/repo", "/approvals"]);
    expect(host.querySelector("a")?.getAttribute("rel")).toContain("noreferrer");
  });

  it("フロントと同じパスでも別のオリジンの URL は、既定の決まりでは文字だけにし、app-or-https では外のリンクにする", () => {
    const markdown = "[別](https://example.com/approvals)";
    expect(body(markdown).querySelector("a")).toBeNull();
    expect(body(markdown).textContent).toContain("別");
    const host = render(<DocumentBody markdown={markdown} links="app-or-https" origin={ORIGIN} />).host;
    expect(host.querySelector("a")?.getAttribute("href")).toBe("https://example.com/approvals");
    expect(host.querySelector("a")?.getAttribute("target")).toBe("_blank");
  });
});

describe("資料の本文の、文の節とコード", () => {
  it("改行と打ち消し線を出し、コードのコピーのボタンは copyCode を渡したときだけ出す", () => {
    const markdown = "一行目  \n二行目 ~~消した~~\n\n```ts\nconst a = 1;\n```\n";
    const plain = render(<DocumentBody markdown={markdown} />).host;
    expect(plain.querySelector("p br")).not.toBeNull();
    expect(plain.querySelector("p")?.textContent).toContain("消した");
    expect(plain.querySelector(".nd-code-head")).toBeNull();
    const { host } = render(<DocumentBody markdown={markdown} copyCode />);
    expect(host.querySelector(".nd-code-head span")?.textContent).toBe("ts");
    expect(host.querySelector(".nd-code-head button")).not.toBeNull();
    expect(host.querySelector("pre code")?.textContent).toBe("const a = 1;");
  });

  it("autolink は文の語だけをリンクにし、コードと、書いた人が付けたリンクの中の語は変えない", () => {
    const autolink = (text: string) => text.split(/(#\d+)/).filter((part) => part !== "").map((part) => (part.startsWith("#") ? { text: part, url: `https://github.com/acme/web/issues/${part.slice(1)}` } : part));
    const markdown = "**#1** と `#2` と [中の #3](https://github.com/acme/web) と [参照の #4][x]\n\n[x]: https://github.com/acme/web/pull/4\n";
    const { host } = render(<DocumentBody markdown={markdown} autolink={autolink} />);
    expect([...host.querySelectorAll("a")].map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["#1", "https://github.com/acme/web/issues/1"],
      ["中の #3", "https://github.com/acme/web"],
    ]);
    expect(host.textContent).toContain("参照の #4");
    expect(host.querySelector("strong a")).not.toBeNull();
  });

  it("代わりの文の無い画像は、何も出さない", () => {
    expect(render(<DocumentBody markdown="前![](https://example.com/a.png)後" />).host.querySelector("p")?.textContent).toBe("前後");
  });
});

const ORIGIN = "https://app.example.com";

describe("resolveLink", () => {
  it.each([
    ["/approvals?x=1#a", "app-or-github", { kind: "app", to: "/approvals?x=1#a" }],
    [`${ORIGIN}/approvals`, "app-or-github", { kind: "app", to: "/approvals" }],
    ["https://github.com/acme/repo/pull/1", "app-or-github", { kind: "external", href: "https://github.com/acme/repo/pull/1" }],
    ["https://example.com/approvals", "app-or-github", null],
    ["https://github.com.example.com/x", "app-or-github", null],
    ["https://example.com/approvals", "app-or-https", { kind: "external", href: "https://example.com/approvals" }],
    ["//example.com/approvals", "app-or-github", null],
    ["/\\example.com/approvals", "app-or-github", null],
    ["http://example.com/", "app-or-https", null],
    ["javascript:alert(1)", "app-or-https", null],
    ["/nowhere", "app-or-https", null],
    ["http://[", "app-or-https", null],
  ] as const)("%s を %s で", (href, policy, expected) => {
    expect(resolveLink(href, policy, ORIGIN)).toEqual(expected);
  });
});
