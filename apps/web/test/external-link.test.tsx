import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createClock } from "@nd-factory/core/clock";
import { useAllowedDomains } from "../src/app/allowed-domains.ts";
import type { RouteClient } from "../src/app/operations.ts";
import { AllowedDomainsContext, useExternalLink } from "../src/ui/external-link.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// 外部のリンクの開き方と、許可されたドメイン（#770）の一覧の読み出しと登録

type Reply = { ok: true; items?: unknown[]; item?: unknown } | { ok: false; status: number; reason: string };
const HREF = "https://docs.example.com/a";
const clock = createClock(() => 0);
const rows = (...domains: string[]): Reply => ({ ok: true, items: domains.map((domain) => ({ domain, created_at: "2026-01-01T00:00:00.000Z" })) });

let open: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  open = vi.spyOn(window, "open").mockReturnValue(null);
});
afterEach(() => {
  unmountAll();
  vi.restoreAllMocks();
});

function Links({ href }: { href: string }) {
  const { follow, dialog } = useExternalLink();
  return (
    <>
      <button type="button" onClick={() => follow(href)}>リンク</button>
      {dialog}
    </>
  );
}

// answer が投げたら、通信の失敗
async function screen(answer: (name: string, item: Record<string, unknown>) => Reply, online = true, href = HREF) {
  const calls: string[] = [];
  const client = {
    call: async (name: string, [item]: readonly [Record<string, unknown>]) => {
      calls.push(name);
      return { kind: "response", status: 200, result: { ok: true, results: [answer(name, item)] } };
    },
  } as unknown as RouteClient<"R2">;
  function App() {
    const { value, failed } = useAllowedDomains(client, false, online, clock);
    return (
      <AllowedDomainsContext value={value}>
        <Links href={href} />
        <button type="button" onClick={value.reload}>読み直す</button>
        <output>{failed === null ? "" : `${failed.domain} ${failed.reason}`}</output>
      </AllowedDomainsContext>
    );
  }
  const { host } = render(<App />);
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
  await settle();
  const press = async (name: string) => {
    click(buttonNamed(host, name));
    await settle();
  };
  return { host, calls, settle, press, dialog: () => host.querySelector("dialog"), check: () => click(host.querySelector<HTMLInputElement>('dialog input[type="checkbox"]') ?? undefined) };
}

describe("useExternalLink と useAllowedDomains", () => {
  it("許可されたドメインは、押した操作の中で noopener,noreferrer 付きで開き、確認を出さない", async () => {
    const s = await screen(() => rows("docs.example.com"));
    click(buttonNamed(s.host, "リンク"));
    expect(open).toHaveBeenCalledExactlyOnceWith(HREF, "_blank", "noopener,noreferrer");
    expect(s.dialog()).toBeNull();
  });

  it("許可されたドメインをユーザー名に入れて見せかけた URL は確かめ、チェックも出さない", async () => {
    const s = await screen(() => rows("docs.example.com"), true, "https://docs.example.com@evil.example.net/");
    await s.press("リンク");
    expect(s.dialog()?.textContent).toContain("evil.example.net");
    expect(s.host.querySelector("dialog input")).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("チェックは初めは外れていて、付けずに開くと登録せず、次も確かめる", async () => {
    const s = await screen(() => rows());
    await s.press("リンク");
    expect(s.host.querySelector<HTMLInputElement>("dialog input")?.checked).toBe(false);
    await s.press("開く");
    expect(open).toHaveBeenCalledTimes(1);
    expect(s.calls).toEqual(["allowed_domains.list"]);
    await s.press("リンク");
    expect(s.dialog()).not.toBeNull();
  });

  it("チェックを付けて開くと登録し、次は確かめない", async () => {
    const s = await screen((name, item) => (name === "allowed_domains.create" ? { ok: true, item: { domain: item["domain"] } } : rows()));
    await s.press("リンク");
    s.check();
    click(buttonNamed(s.host, "開く"));
    // 登録の結果を待たずに開く
    expect(open).toHaveBeenCalledTimes(1);
    await s.settle();
    await s.press("リンク");
    expect(s.dialog()).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("登録に失敗してもリンクは開き、失敗を知らせ、次も確かめる", async () => {
    const s = await screen((name) => (name === "allowed_domains.create" ? { ok: false, status: 409, reason: "allowed_domain_limit" } : rows()));
    await s.press("リンク");
    s.check();
    await s.press("開く");
    expect(open).toHaveBeenCalledTimes(1);
    expect(s.host.querySelector("output")?.textContent).toBe("docs.example.com errors.reason.allowed_domain_limit");
    await s.press("リンク");
    expect(s.dialog()).not.toBeNull();
  });

  it.each([
    ["一覧を読めない", () => ({ ok: false, status: 503, reason: "unavailable" }) as Reply, true],
    ["つながっていない", () => rows("docs.example.com"), false],
  ])("%s ときは確かめる", async (_name, answer, online) => {
    const s = await screen(answer, online);
    await s.press("リンク");
    expect(s.dialog()).not.toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("読み直しに失敗したら、前の一覧で開き続けない", async () => {
    let fail = false;
    const s = await screen(() => (fail ? { ok: false, status: 503, reason: "unavailable" } : rows("docs.example.com")));
    fail = true;
    await s.press("読み直す");
    await s.press("リンク");
    expect(s.dialog()).not.toBeNull();
  });
});
