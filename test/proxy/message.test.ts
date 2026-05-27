import { describe, it, expect } from "vitest";
import { isEvent, isResponse, isRequest, parseMessage, type Message } from "../../src/proxy/message.js";

describe("Message classification", () => {
  it("isEvent: no id, has method", () => {
    expect(isEvent({ method: "Debugger.paused" })).toBe(true);
    expect(isEvent({ id: 1, method: "Debugger.enable" })).toBe(false);
  });

  it("isResponse: has id, no method", () => {
    expect(isResponse({ id: 1, result: {} })).toBe(true);
    expect(isResponse({ id: 1, method: "Debugger.enable" })).toBe(false);
  });

  it("isRequest: has id and method", () => {
    expect(isRequest({ id: 1, method: "Debugger.enable" })).toBe(true);
    expect(isRequest({ id: 1, result: {} })).toBe(false);
  });

  it("parseMessage round-trips", () => {
    const raw = JSON.stringify({ id: 7, method: "Debugger.enable", params: { x: 1 } });
    const m = parseMessage(raw);
    expect(m).toEqual({ id: 7, method: "Debugger.enable", params: { x: 1 } });
  });

  it("parseMessage returns null on garbage", () => {
    expect(parseMessage("not json")).toBeNull();
  });

  it("parseMessage rejects non-object JSON values", () => {
    expect(parseMessage("[]")).toBeNull();
    expect(parseMessage("[1,2,3]")).toBeNull();
    expect(parseMessage("null")).toBeNull();
    expect(parseMessage("42")).toBeNull();
    expect(parseMessage("\"hi\"")).toBeNull();
  });
});
