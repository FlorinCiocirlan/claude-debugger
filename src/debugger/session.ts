import { Fanout } from "../proxy/fanout.js";
import { Remapper, ClientType } from "../proxy/remapper.js";
import { Client } from "../proxy/client.js";
import { ProxyServer } from "../proxy/server.js";
import type { Message } from "../proxy/message.js";

export type ConnectOptions = {
  chromeHttpBase?: string;
  proxyPort?: number;
  targetUrlFilter?: string;
};

export type ScriptParsed = { scriptId: string; url: string };
export type PausedState = { callFrames: any[]; reason: string; hitBreakpoints?: string[] };
export type ConnectInfo = { wsUrl: string; title: string; proxyPort: number };

type Deferred<T> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void };
function defer<T>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

export class CdpError extends Error {
  constructor(public code: number, message: string) { super(message); }
}
export class SessionClosedError extends Error {
  constructor() { super("session closed"); }
}

export class Session {
  readonly fanout: Fanout;
  readonly remapper: Remapper;
  readonly client: Client;
  readonly proxy: ProxyServer | null;
  readonly info: ConnectInfo;
  private nextMcpId = 1;
  private scriptsByUrl = new Map<string, ScriptParsed>();
  private paused: PausedState | null = null;
  private pauseWaiters: Deferred<PausedState>[] = [];
  private closed = false;

  private constructor(args: { fanout: Fanout; remapper: Remapper; client: Client; proxy: ProxyServer | null; info: ConnectInfo }) {
    this.fanout = args.fanout;
    this.remapper = args.remapper;
    this.client = args.client;
    this.proxy = args.proxy;
    this.info = args.info;
    this.fanout.subscribe("mcp", (msg) => this.handleEvent(msg));
  }

  static async connect(opts: ConnectOptions = {}): Promise<Session> {
    const chromeHttpBase = opts.chromeHttpBase ?? "http://localhost:9222";
    const proxyPort = opts.proxyPort ?? 9223;

    const listRes = await fetch(`${chromeHttpBase}/json`);
    if (!listRes.ok) throw new Error(`Chrome /json returned ${listRes.status}`);
    const targets = (await listRes.json()) as Array<{ type: string; title: string; url: string; webSocketDebuggerUrl: string }>;
    const candidate = targets.find((t) => t.type === "page" && (!opts.targetUrlFilter || t.url.includes(opts.targetUrlFilter)));
    if (!candidate) throw new Error("no Chrome page target available");

    const fanout = new Fanout();
    const remapper = new Remapper();
    const client = new Client(fanout, remapper);
    await client.connect(candidate.webSocketDebuggerUrl);

    const chromeUrl = new URL(chromeHttpBase);
    const chromeHost = `${chromeUrl.hostname}:${chromeUrl.port}`;
    let proxy: ProxyServer | null = null;
    let listeningPort = 0;
    if (proxyPort >= 0) {
      proxy = new ProxyServer({ fanout, remapper, client, chromeHttpBase, chromeHost });
      try {
        listeningPort = await proxy.listen(proxyPort);
      } catch (err) {
        await client.close();
        throw new Error(`proxy could not bind port ${proxyPort}: ${(err as Error).message}`);
      }
    }

    const s = new Session({
      fanout, remapper, client, proxy,
      info: { wsUrl: candidate.webSocketDebuggerUrl, title: candidate.title, proxyPort: listeningPort },
    });

    await Promise.all([
      s.sendCmd("Debugger.enable"),
      s.sendCmd("Runtime.enable"),
      s.sendCmd("Page.enable"),
    ]);
    return s;
  }

  async disconnect(): Promise<void> {
    this.closed = true;
    this.fanout.unsubscribe("mcp");
    if (this.proxy) await this.proxy.close();
    await this.client.close();
    for (const w of this.pauseWaiters) w.reject(new SessionClosedError());
    this.pauseWaiters = [];
  }

  scriptForUrl(url: string): ScriptParsed | undefined { return this.scriptsByUrl.get(url); }
  isPaused(): PausedState | null { return this.paused; }

  /** Sends a CDP command and resolves with the result envelope. */
  sendCmd<T = unknown>(method: string, params?: unknown, timeoutMs = 10_000): Promise<T> {
    if (this.closed) return Promise.reject(new SessionClosedError());
    const originalId = this.nextMcpId++;
    const d = defer<Message>();
    const remapped = this.remapper.register(ClientType.MCP, originalId, (reply) => d.resolve(reply));
    this.client.send({ id: remapped, method, params });

    const timeout = new Promise<Message>((_, reject) => {
      setTimeout(() => reject(new Error(`timeout waiting for response to ${method}`)), timeoutMs);
    });
    return Promise.race([d.promise, timeout]).then((reply) => {
      if (reply.error) throw new CdpError(reply.error.code, reply.error.message);
      return (reply.result ?? {}) as T;
    });
  }

  // ---- control flow ----
  async continue(): Promise<void> { await this.sendCmd("Debugger.resume"); }
  async stepOver(): Promise<void> { await this.sendCmd("Debugger.stepOver"); }
  async stepInto(): Promise<void> { await this.sendCmd("Debugger.stepInto"); }
  async stepOut(): Promise<void>  { await this.sendCmd("Debugger.stepOut"); }

  waitForPause(timeoutMs: number): Promise<PausedState> {
    if (this.paused) return Promise.resolve(this.paused);
    const d = defer<PausedState>();
    this.pauseWaiters.push(d);
    const timer = setTimeout(() => {
      const i = this.pauseWaiters.indexOf(d);
      if (i >= 0) this.pauseWaiters.splice(i, 1);
      d.reject(new Error("timeout waiting for pause"));
    }, timeoutMs);
    d.promise.then(() => clearTimeout(timer), () => clearTimeout(timer));
    return d.promise;
  }

  // ---- breakpoints ----
  private breakpoints = new Map<string, { url: string; lineNumber: number; columnNumber?: number; condition?: string }>();

  async setBreakpoint(args: { url: string; lineNumber: number; columnNumber?: number; condition?: string }): Promise<{ breakpointId: string }> {
    const urlRegex = args.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const res = await this.sendCmd<{ breakpointId: string }>("Debugger.setBreakpointByUrl", {
      urlRegex,
      lineNumber: args.lineNumber,
      columnNumber: args.columnNumber,
      condition: args.condition,
    });
    this.breakpoints.set(res.breakpointId, {
      url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition,
    });
    return { breakpointId: res.breakpointId };
  }

  async removeBreakpoint(breakpointId: string): Promise<void> {
    await this.sendCmd("Debugger.removeBreakpoint", { breakpointId });
    this.breakpoints.delete(breakpointId);
  }

  listBreakpoints(): Array<{ breakpointId: string; url: string; lineNumber: number; columnNumber?: number; condition?: string }> {
    return [...this.breakpoints.entries()].map(([breakpointId, v]) => ({ breakpointId, ...v }));
  }

  // ---- inspection ----
  getCallStack(): Array<{ functionName: string; url: string; lineNumber: number; columnNumber: number }> {
    if (!this.paused) return [];
    return (this.paused.callFrames ?? []).map((f: any) => ({
      functionName: f.functionName ?? "",
      url: f.url ?? "",
      lineNumber: f.location?.lineNumber ?? 0,
      columnNumber: f.location?.columnNumber ?? 0,
    }));
  }

  async getLocals(callFrameIndex: number): Promise<Array<{ name: string; value: unknown; scopeType: string }>> {
    if (!this.paused) throw new Error("not paused");
    const frame = (this.paused.callFrames ?? [])[callFrameIndex];
    if (!frame) throw new Error(`no call frame at index ${callFrameIndex}`);
    const out: Array<{ name: string; value: unknown; scopeType: string }> = [];
    for (const scope of frame.scopeChain ?? []) {
      const objectId = scope?.object?.objectId;
      if (!objectId) continue;
      const res = await this.sendCmd<{ result: Array<{ name: string; value: unknown }> }>("Runtime.getProperties", {
        objectId, ownProperties: true, accessorPropertiesOnly: false, generatePreview: true,
      });
      for (const p of res.result ?? []) {
        out.push({ name: p.name, value: p.value, scopeType: scope.type });
      }
    }
    return out;
  }

  async evaluate(expression: string, callFrameIndex?: number): Promise<unknown> {
    if (typeof callFrameIndex === "number" && this.paused) {
      const frame = (this.paused.callFrames ?? [])[callFrameIndex];
      if (!frame) throw new Error(`no call frame at index ${callFrameIndex}`);
      const r = await this.sendCmd<{ result: unknown }>("Debugger.evaluateOnCallFrame", {
        callFrameId: frame.callFrameId, expression, returnByValue: true,
      });
      return r.result;
    }
    const r = await this.sendCmd<{ result: unknown }>("Runtime.evaluate", {
      expression, returnByValue: true,
    });
    return r.result;
  }

  async getSource(args: { scriptId?: string; url?: string }): Promise<string> {
    let scriptId = args.scriptId;
    if (!scriptId && args.url) scriptId = this.scriptsByUrl.get(args.url)?.scriptId;
    if (!scriptId) throw new Error(`no scriptId for url ${args.url}`);
    const r = await this.sendCmd<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId });
    return r.scriptSource;
  }

  private handleEvent(msg: Message): void {
    switch (msg.method) {
      case "Debugger.paused": {
        this.paused = msg.params as PausedState;
        const waiters = this.pauseWaiters; this.pauseWaiters = [];
        for (const w of waiters) w.resolve(this.paused);
        break;
      }
      case "Debugger.resumed":
        this.paused = null;
        break;
      case "Debugger.scriptParsed": {
        const p = msg.params as ScriptParsed;
        if (p?.url) this.scriptsByUrl.set(p.url, p);
        break;
      }
    }
  }
}
