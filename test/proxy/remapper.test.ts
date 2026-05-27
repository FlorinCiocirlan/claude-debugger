import { describe, it, expect } from "vitest";
import { Remapper, ClientType } from "../../src/proxy/remapper.js";

describe("Remapper", () => {
  it("IntelliJ and MCP IDs never collide for the same original ID", () => {
    const r = new Remapper();
    const ij = r.remap(ClientType.IntelliJ, 1);
    const mcp = r.remap(ClientType.MCP, 1);
    expect(ij).not.toBe(mcp);
  });

  it("register stores reply callback and resolve returns the original id", () => {
    const r = new Remapper();
    let received: unknown = null;
    const remapped = r.register(ClientType.MCP, 5, (msg) => { received = msg; });
    const resolved = r.resolve(remapped);
    expect(resolved).not.toBeNull();
    expect(resolved!.client).toBe(ClientType.MCP);
    expect(resolved!.originalId).toBe(5);
    resolved!.onReply({ id: 5, result: { ok: true } });
    expect(received).toEqual({ id: 5, result: { ok: true } });
  });

  it("resolve is one-shot — second call returns null", () => {
    const r = new Remapper();
    const remapped = r.register(ClientType.MCP, 5, () => {});
    expect(r.resolve(remapped)).not.toBeNull();
    expect(r.resolve(remapped)).toBeNull();
  });

  it("resolve returns null for unknown id", () => {
    const r = new Remapper();
    expect(r.resolve(99999)).toBeNull();
  });

  it("forgetClient drops only that client's pending entries", () => {
    const r = new Remapper();
    const ijId = r.register(ClientType.IntelliJ, 1, () => {});
    const mcpId = r.register(ClientType.MCP, 1, () => {});
    r.forgetClient(ClientType.IntelliJ);
    expect(r.resolve(ijId)).toBeNull();
    expect(r.resolve(mcpId)).not.toBeNull();
  });
});
