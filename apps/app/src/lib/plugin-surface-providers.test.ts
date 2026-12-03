// @vitest-environment jsdom
import { COMPACT_VIEWPORT_QUERY } from "@bb/shared-ui/hooks/use-compact-viewport";
import { afterEach, describe, expect, it, vi } from "vitest";
import { frontendPriorityPluginIds } from "./plugin-surface-providers";

function setCompactViewport(compact: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: compact && query === COMPACT_VIEWPORT_QUERY,
    })),
  );
}

function remember(surface: string, pluginId: string) {
  window.localStorage.setItem(
    `bb.plugin-surface-provider.2.${surface}`,
    JSON.stringify({ pluginId }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
});

describe("frontendPriorityPluginIds", () => {
  it("keeps sidebar and composer providers on desktop thread routes", () => {
    setCompactViewport(false);
    expect(frontendPriorityPluginIds("/threads/thr_1")).toEqual(
      expect.arrayContaining(["thread-list", "navigation", "bb--composer"]),
    );
  });

  it.each(["/threads/thr_1", "/projects/proj_1/threads/thr_1"])(
    "defers sidebar providers on compact thread route %s",
    (path) => {
      setCompactViewport(true);
      remember("thread-panel-tab", "side-chat");
      const defaults = frontendPriorityPluginIds(path);
      expect(defaults).not.toContain("thread-list");
      expect(defaults).not.toContain("navigation");
      expect(defaults).toEqual(
        expect.arrayContaining(["bb--composer", "side-chat"]),
      );

      remember("thread-list", "bb-sidebar");
      remember("sidebar-navigation", "bb-sidebar");
      const remembered = frontendPriorityPluginIds(path);
      expect(remembered).not.toContain("bb-sidebar");
      expect(remembered).toEqual(
        expect.arrayContaining(["bb--composer", "side-chat"]),
      );
    },
  );

  it("keeps sidebar providers on compact non-thread routes", () => {
    setCompactViewport(true);
    expect(frontendPriorityPluginIds("/")).toEqual(
      expect.arrayContaining(["thread-list", "navigation", "bb--composer"]),
    );
  });
});
