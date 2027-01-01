import { describe, expect, it } from "vitest";
import { nextLocalPort, sshDestination, sshForwardCommand, wslForwardCommand } from "../src/local-env-routes.ts";

// ほかの端末から開く道の元（#2884。docs/nd-factory/local-environment-routes.md の「SSH のポートフォワード」）

/** `-L` に書いた、手元で待つ所 */
const listens = (command: string): string[] => [...command.matchAll(/-L "?(\S+?):127\.0\.0\.1:18081/g)].map((match) => match[1]!);

describe("ほかの端末から開く SSH のコマンド", () => {
  it("手元の 127.0.0.1 と ::1 だけで待ち、手元の番号だけを替えられる", () => {
    expect(listens(sshForwardCommand({ port: 18081 }))).toEqual(["127.0.0.1:18081", "[::1]:18081"]);
    expect(listens(sshForwardCommand({ port: 18081, localPort: 28081 }))).toEqual(["127.0.0.1:28081", "[::1]:28081"]);
    expect(sshForwardCommand({ port: 18081 })).not.toMatch(/0\.0\.0\.0|\*| -g /);
  });

  it("WSL を通す形は、手元で待つ番号を先に調べ、使用中なら ssh を起こす側へ進まない", () => {
    const forward = { port: 18081, localPort: 28081, destination: "taro@macbook.local" };
    const [check, otherwise] = wslForwardCommand(forward).split(" else ");
    expect(check).toMatch(/-LocalPort 28081 /);
    expect(check).not.toContain("ssh");
    expect(otherwise).toBe(`{ wsl -e ${sshForwardCommand(forward)} }`);
  });

  it("宛先が無ければ印を置く", () => {
    expect(sshForwardCommand({ port: 18081 })).toMatch(/ <宛先>$/);
    expect(sshForwardCommand({ port: 18081, destination: "taro@macbook.local" })).toMatch(/ taro@macbook\.local$/);
  });

  it.each(["taro@macbook.local", "mac_book-1"])("宛先 %s を受ける", (destination) => {
    expect(sshDestination.safeParse(destination).success).toBe(true);
  });

  it.each(["-oProxyCommand=x", "-V", "", "a b", "a;b", "$(a)", "a\n", "fe80::1"])("宛先 %j を受けず、コマンドも作らない", (destination) => {
    expect(sshDestination.safeParse(destination).success).toBe(false);
    expect(() => sshForwardCommand({ port: 18081, destination })).toThrow();
    expect(() => wslForwardCommand({ port: 18081, destination })).toThrow();
  });

  it("次に試す番号は、上限を超えず、替えるたびに違う", () => {
    const tried = [18_999];
    for (let count = 0; count < 4; count += 1) tried.push(nextLocalPort(tried.at(-1)!));
    expect(tried[1]).toBe(28_999);
    expect(new Set(tried).size).toBe(5);
    expect(Math.max(...tried)).toBeLessThanOrEqual(65_535);
    expect(Math.min(...tried)).toBeGreaterThan(1023);
  });
});
