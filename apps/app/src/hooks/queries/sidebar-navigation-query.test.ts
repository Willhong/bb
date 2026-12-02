import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { sidebarNavigationThreadSelectionQueryOptions } from "./sidebar-navigation-query";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("revalidates the sidebar bootstrap with the query's abort signal", async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ projects: [] }), {
      headers: { "content-type": "application/json" },
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const client = new QueryClient();
  const options = sidebarNavigationThreadSelectionQueryOptions((data) => data);

  await client.fetchQuery(options);

  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toContain("/api/v1/sidebar-bootstrap");
  expect(init.cache).toBe("no-cache");
  expect(init.signal).toBeInstanceOf(AbortSignal);
  client.clear();
});
