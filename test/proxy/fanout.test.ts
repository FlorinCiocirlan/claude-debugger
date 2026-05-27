import { describe, it, expect, vi } from "vitest";
import { Fanout } from "../../src/proxy/fanout.js";

describe("Fanout", () => {
  it("broadcasts to all subscribers", () => {
    const f = new Fanout();
    const a = vi.fn();
    const b = vi.fn();
    f.subscribe("a", a);
    f.subscribe("b", b);
    const msg = { method: "Debugger.paused" };
    f.publish(msg);
    expect(a).toHaveBeenCalledWith(msg);
    expect(b).toHaveBeenCalledWith(msg);
  });

  it("unsubscribe stops delivery", () => {
    const f = new Fanout();
    const a = vi.fn();
    f.subscribe("a", a);
    f.unsubscribe("a");
    f.publish({ method: "Debugger.resumed" });
    expect(a).not.toHaveBeenCalled();
  });

  it("late subscriber does not see past events", () => {
    const f = new Fanout();
    f.publish({ method: "Debugger.paused" });
    const a = vi.fn();
    f.subscribe("a", a);
    expect(a).not.toHaveBeenCalled();
  });

  it("subscribing same id twice replaces the previous handler", () => {
    const f = new Fanout();
    const a = vi.fn();
    const b = vi.fn();
    f.subscribe("x", a);
    f.subscribe("x", b);
    f.publish({ method: "Debugger.paused" });
    expect(a).not.toHaveBeenCalled();
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("exception in one subscriber does not block others", () => {
    const f = new Fanout();
    f.subscribe("bad", () => { throw new Error("boom"); });
    const ok = vi.fn();
    f.subscribe("ok", ok);
    f.publish({ method: "Debugger.paused" });
    expect(ok).toHaveBeenCalledTimes(1);
  });
});
