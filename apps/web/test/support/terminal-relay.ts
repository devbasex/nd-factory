import { createRelayEndpoint, RELAY_KINDS, type RelayEndpoint } from "@nd-factory/core/editor-relay";
import { encodeTerminalEvent, encodeTerminalOutput, type TerminalEvent, type TerminalRequest, terminalRequest } from "@nd-factory/core/terminal-relay";

// ターミナルのテストの、偽の WebSocket。暗号化した通の行き来は本物を通す

type Sent = { readonly channel: number; readonly request: TerminalRequest };

/** 中継の 1 本と、その先の nd ランタイム */
export class Relay extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static made: Relay[] = [];
  readyState: number = Relay.CONNECTING;
  readonly got: Sent[] = [];
  /** フロントが送った、中身のある通の数 */
  packets = 0;
  readonly ticket: string;
  private readonly runtime: Promise<RelayEndpoint>;
  constructor(_url: string, protocols: string[]) {
    super();
    this.ticket = protocols[1]!;
    Relay.made.push(this);
    const toBrowser = { send: (text: string) => void this.dispatchEvent(new MessageEvent("message", { data: text })) };
    this.runtime = createRelayEndpoint("runtime", toBrowser, (items) => {
      for (const { channel, kind, data } of items) if (kind === RELAY_KINDS.terminal) this.got.push({ channel, request: terminalRequest(data)! });
    });
  }
  link() {
    this.readyState = Relay.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  send(text: string) {
    if (text.startsWith("d")) this.packets += 1;
    void this.runtime.then((endpoint) => endpoint.receive(text));
  }
  /** nd ランタイムから、知らせか出力を送る */
  async reply(channel: number, what: TerminalEvent | string) {
    const data = typeof what === "string" ? encodeTerminalOutput(new TextEncoder().encode(what)) : encodeTerminalEvent(what);
    (await this.runtime).send({ channel, kind: RELAY_KINDS.terminal, data });
  }
  close() {
    this.readyState = Relay.CLOSED;
  }
  drop() {
    this.close();
    this.dispatchEvent(new Event("close"));
  }
}
