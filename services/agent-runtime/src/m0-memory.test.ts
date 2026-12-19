import { describe, expect, it } from "vitest";
import { AgentMemoryManager } from "./memory.js";

describe("M0 memory isolation", () => {
  it("does not include another principal's default memories", () => {
    const manager = AgentMemoryManager.getInstance();
    manager.addMemory(
      "authenticated-tenant",
      "authenticated-user",
      "decision",
      "M0_PRIVATE_SENTINEL",
    );
    expect(
      manager
        .getMemories("different-tenant", "different-user")
        .some((m) => m.content === "M0_PRIVATE_SENTINEL"),
    ).toBe(false);
  });
  it("uses collision-free principal keys", () => {
    const manager = AgentMemoryManager.getInstance();
    manager.addMemory("a:b", "c", "decision", "M0_KEY_SENTINEL");
    expect(manager.getMemories("a", "b:c").some((m) => m.content === "M0_KEY_SENTINEL")).toBe(
      false,
    );
  });
  it("returns copies rather than mutable stored memory references", () => {
    const manager = AgentMemoryManager.getInstance();
    const entry = manager.addMemory("m0-private", "u1", "decision", "original");
    entry.content = "mutated add result";
    const memories = manager.getMemories("m0-private", "u1");
    memories[0].content = "mutated read result";
    expect(manager.getMemories("m0-private", "u1")[0].content).toBe("original");
    expect(manager.getMemories("m0-private", "u2")).toEqual([]);
  });
});
