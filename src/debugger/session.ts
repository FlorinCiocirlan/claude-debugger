import { Fanout } from "../proxy/fanout.js";
import { Remapper, ClientType } from "../proxy/remapper.js";
import { Client } from "../proxy/client.js";
import { ProxyServer } from "../proxy/server.js";
import type { Message } from "../proxy/message.js";
import { parseSourceMap, parseDataUriSourceMap, matchSourceIndex, findGeneratedLocation, getSourceContent, type SourceMap } from "./sourcemap.js";

export type ConnectOptions = {
  chromeHttpBase?: string;
  /** When true, also start the IntelliJ proxy on `proxyPort` so IntelliJ↔MCP breakpoint mirroring works.
   *  Default false: MCP connects directly to Chrome's CDP, sharing the target with any already-attached debugger. */
  useProxy?: boolean;
  /** Only honored when useProxy is true. Defaults to 9223. Use 0 for an ephemeral port (tests). */
  proxyPort?: number;
  targetUrlFilter?: string;
};

export type ScriptParsed = { scriptId: string; url: string; sourceMapURL?: string };
export type PausedState = { callFrames: any[]; reason: string; hitBreakpoints?: string[] };
export type ConnectInfo = { wsUrl: string; title: string; proxyPort: number; useProxy: boolean };
export type BreakpointRecord = {
  url: string;
  lineNumber: number;
  columnNumber?: number;
  condition?: string;
  source: "mcp" | "intellij";
};
export type BreakpointLocation = { scriptId: string; lineNumber: number; columnNumber?: number; scriptUrl?: string };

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
  private sourceMaps = new Map<string, { scriptId: string; scriptUrl: string; map: SourceMap }>();
  /** by-URL breakpointId → original args. Tried again every time a new source map loads. */
  private deferredSourceMapBreakpoints = new Map<string, { url: string; lineNumber: number; columnNumber?: number; condition?: string }>();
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
    const useProxy = opts.useProxy ?? false;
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
    if (useProxy) {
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
      info: { wsUrl: candidate.webSocketDebuggerUrl, title: candidate.title, proxyPort: listeningPort, useProxy },
    });
    if (proxy) {
      proxy.setBreakpointMirror({
        onSet: (req, reply) => s.recordExternalBreakpointSet(req, reply),
        onRemove: (req) => s.recordExternalBreakpointRemove(req),
      });
    }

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
  listScripts(): ScriptParsed[] { return [...this.scriptsByUrl.values()]; }
  listSourceMaps(): Array<{ scriptId: string; scriptUrl: string; sources: string[] }> {
    return [...this.sourceMaps.values()].map((e) => ({ scriptId: e.scriptId, scriptUrl: e.scriptUrl, sources: e.map.sources }));
  }
  isPaused(): PausedState | null { return this.paused; }

  /** Load (data: URI or HTTP) a source map and index it by scriptId. Safe to call repeatedly. */
  async loadSourceMap(scriptId: string, scriptUrl: string, sourceMapURL: string): Promise<void> {
    if (this.sourceMaps.has(scriptId)) return;
    let map: SourceMap | null = null;
    if (sourceMapURL.startsWith("data:")) {
      try { map = parseDataUriSourceMap(sourceMapURL); } catch { map = null; }
    } else {
      try {
        const abs = new URL(sourceMapURL, scriptUrl).toString();
        const res = await fetch(abs);
        if (res.ok) map = parseSourceMap(await res.text());
      } catch { map = null; }
    }
    if (!map || !Array.isArray(map.sources) || typeof map.mappings !== "string") return;
    this.sourceMaps.set(scriptId, { scriptId, scriptUrl, map });
    await this.retryDeferredBreakpoints();
  }

  /** For each pending source-map breakpoint, try to resolve against the now-current source maps. */
  private async retryDeferredBreakpoints(): Promise<void> {
    if (this.deferredSourceMapBreakpoints.size === 0) return;
    const entries = [...this.deferredSourceMapBreakpoints.entries()];
    for (const [oldBreakpointId, args] of entries) {
      const smHit = this.findSourceMapForSource(args.url);
      if (!smHit) continue;
      const gen = findGeneratedLocation(smHit.map, args.url, args.lineNumber);
      if (!gen) continue;
      try { await this.sendCmd("Debugger.removeBreakpoint", { breakpointId: oldBreakpointId }); } catch {}
      try {
        const byLoc = await this.sendCmd<{ breakpointId: string; actualLocation: { scriptId: string; lineNumber: number; columnNumber: number } }>("Debugger.setBreakpoint", {
          location: { scriptId: smHit.scriptId, lineNumber: gen.genLine, columnNumber: gen.genCol },
          condition: args.condition,
        });
        const loc: BreakpointLocation = {
          scriptId: byLoc.actualLocation.scriptId,
          lineNumber: byLoc.actualLocation.lineNumber,
          columnNumber: byLoc.actualLocation.columnNumber,
          scriptUrl: this.scriptUrlForId(byLoc.actualLocation.scriptId) ?? smHit.scriptUrl,
        };
        const prev = this.breakpoints.get(oldBreakpointId);
        this.breakpoints.delete(oldBreakpointId);
        this.breakpoints.set(byLoc.breakpointId, prev ?? { url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition, source: "mcp" });
        this.deferredSourceMapBreakpoints.delete(oldBreakpointId);
        this.broadcastBreakpointResolved(byLoc.breakpointId, loc);
      } catch {
        // leave deferred for next attempt
      }
    }
  }

  /** Look up the first source map whose sources contain a path matching `requested`. */
  findSourceMapForSource(requested: string): { scriptId: string; scriptUrl: string; map: SourceMap; sourceIdx: number } | null {
    for (const entry of this.sourceMaps.values()) {
      const idx = matchSourceIndex(entry.map.sources, requested);
      if (idx >= 0) return { ...entry, sourceIdx: idx };
    }
    return null;
  }

  /** Sends a CDP command and resolves with the result envelope. */
  sendCmd<T = unknown>(method: string, params?: unknown, timeoutMs = 10_000): Promise<T> {
    if (this.closed) return Promise.reject(new SessionClosedError());
    const originalId = this.nextMcpId++;
    const d = defer<Message>();
    const remapped = this.remapper.register(ClientType.MCP, originalId, (reply) => d.resolve(reply));
    this.client.send({ id: remapped, method, params });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<Message>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timeout waiting for response to ${method}`)), timeoutMs);
    });
    return Promise.race([d.promise, timeout]).finally(() => clearTimeout(timer)).then((reply) => {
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
  private breakpoints = new Map<string, BreakpointRecord>();

  async setBreakpoint(args: { url: string; lineNumber: number; columnNumber?: number; condition?: string }): Promise<{ breakpointId: string; locations: BreakpointLocation[]; resolvedVia?: "url" | "sourcemap" }> {
    const urlRegex = args.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const res = await this.sendCmd<{ breakpointId: string; locations?: Array<{ scriptId: string; lineNumber: number; columnNumber?: number }> }>("Debugger.setBreakpointByUrl", {
      urlRegex,
      lineNumber: args.lineNumber,
      columnNumber: args.columnNumber,
      condition: args.condition,
    });
    const directLocations = (res.locations ?? []).map((l) => ({
      scriptId: l.scriptId, lineNumber: l.lineNumber, columnNumber: l.columnNumber,
      scriptUrl: this.scriptUrlForId(l.scriptId),
    }));

    if (directLocations.length > 0) {
      this.breakpoints.set(res.breakpointId, {
        url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition, source: "mcp",
      });
      for (const loc of directLocations) this.broadcastBreakpointResolved(res.breakpointId, loc);
      return { breakpointId: res.breakpointId, locations: directLocations, resolvedVia: "url" };
    }

    // Fallback: try source-map resolution.
    const smHit = this.findSourceMapForSource(args.url);
    if (!smHit) {
      this.breakpoints.set(res.breakpointId, {
        url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition, source: "mcp",
      });
      this.deferredSourceMapBreakpoints.set(res.breakpointId, { url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition });
      return { breakpointId: res.breakpointId, locations: [] };
    }
    const gen = findGeneratedLocation(smHit.map, args.url, args.lineNumber);
    if (!gen) {
      this.breakpoints.set(res.breakpointId, {
        url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition, source: "mcp",
      });
      this.deferredSourceMapBreakpoints.set(res.breakpointId, { url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition });
      return { breakpointId: res.breakpointId, locations: [] };
    }
    // Drop the unresolved by-URL breakpoint to avoid leaking it.
    try { await this.sendCmd("Debugger.removeBreakpoint", { breakpointId: res.breakpointId }); } catch {}
    const byLoc = await this.sendCmd<{ breakpointId: string; actualLocation: { scriptId: string; lineNumber: number; columnNumber: number } }>("Debugger.setBreakpoint", {
      location: { scriptId: smHit.scriptId, lineNumber: gen.genLine, columnNumber: gen.genCol },
      condition: args.condition,
    });
    const loc: BreakpointLocation = {
      scriptId: byLoc.actualLocation.scriptId,
      lineNumber: byLoc.actualLocation.lineNumber,
      columnNumber: byLoc.actualLocation.columnNumber,
      scriptUrl: this.scriptUrlForId(byLoc.actualLocation.scriptId) ?? smHit.scriptUrl,
    };
    this.breakpoints.set(byLoc.breakpointId, {
      url: args.url, lineNumber: args.lineNumber, columnNumber: args.columnNumber, condition: args.condition, source: "mcp",
    });
    this.broadcastBreakpointResolved(byLoc.breakpointId, loc);
    return { breakpointId: byLoc.breakpointId, locations: [loc], resolvedVia: "sourcemap" };
  }

  async removeBreakpoint(breakpointId: string): Promise<void> {
    await this.sendCmd("Debugger.removeBreakpoint", { breakpointId });
    this.breakpoints.delete(breakpointId);
    this.deferredSourceMapBreakpoints.delete(breakpointId);
  }

  listBreakpoints(): Array<{ breakpointId: string } & BreakpointRecord> {
    return [...this.breakpoints.entries()].map(([breakpointId, v]) => ({ breakpointId, ...v }));
  }

  /** Called by the proxy when IntelliJ sets a breakpoint via setBreakpointByUrl or setBreakpoint. */
  recordExternalBreakpointSet(req: Message, reply: Message): void {
    const result = (reply.result ?? {}) as { breakpointId?: string };
    if (!result.breakpointId) return;
    const p = (req.params ?? {}) as Record<string, any>;
    const url = typeof p.url === "string" ? p.url : (typeof p.urlRegex === "string" ? p.urlRegex : (p.location?.scriptId ?? ""));
    const lineNumber = typeof p.lineNumber === "number" ? p.lineNumber : (p.location?.lineNumber ?? 0);
    const columnNumber = typeof p.columnNumber === "number" ? p.columnNumber : p.location?.columnNumber;
    const condition = typeof p.condition === "string" ? p.condition : undefined;
    this.breakpoints.set(result.breakpointId, { url, lineNumber, columnNumber, condition, source: "intellij" });
  }

  /** Called by the proxy when IntelliJ removes a breakpoint. */
  recordExternalBreakpointRemove(req: Message): void {
    const id = (req.params as { breakpointId?: string } | undefined)?.breakpointId;
    if (id) this.breakpoints.delete(id);
  }

  private scriptUrlForId(scriptId: string): string | undefined {
    for (const s of this.scriptsByUrl.values()) if (s.scriptId === scriptId) return s.url;
    return undefined;
  }

  private broadcastBreakpointResolved(breakpointId: string, location: BreakpointLocation): void {
    const evt: Message = {
      method: "Debugger.breakpointResolved",
      params: { breakpointId, location: { scriptId: location.scriptId, lineNumber: location.lineNumber, columnNumber: location.columnNumber ?? 0 } },
    };
    this.fanout.publish(evt);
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
      expression, returnByValue: true, awaitPromise: this.paused == null,
    });
    return r.result;
  }

  async getSource(args: { scriptId?: string; url?: string }): Promise<string> {
    let scriptId = args.scriptId;
    if (!scriptId && args.url) scriptId = this.scriptsByUrl.get(args.url)?.scriptId;
    if (scriptId) {
      const r = await this.sendCmd<{ scriptSource: string }>("Debugger.getScriptSource", { scriptId });
      return r.scriptSource;
    }
    // Fallback: try source maps' sourcesContent.
    if (args.url) {
      for (const entry of this.sourceMaps.values()) {
        const content = getSourceContent(entry.map, args.url);
        if (content != null) return content;
      }
    }
    throw new Error(`no scriptId for url ${args.url} (and no source-map sourcesContent match)`);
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
        if (p?.url) this.scriptsByUrl.set(p.url, { scriptId: p.scriptId, url: p.url, sourceMapURL: p.sourceMapURL });
        if (p?.sourceMapURL && p?.scriptId && p?.url) {
          this.loadSourceMap(p.scriptId, p.url, p.sourceMapURL).catch(() => {});
        }
        break;
      }
    }
  }
}
