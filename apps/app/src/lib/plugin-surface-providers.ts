import { useEffect } from "react";
import { z } from "zod";
import { COMPACT_VIEWPORT_QUERY } from "@bb/shared-ui/hooks/use-compact-viewport";
import { getMediaQuerySnapshot } from "@bb/shared-ui/hooks/use-media-query";
import { createLastKnownCache } from "@/lib/last-known-cache";
import { usePluginFrontendBootComplete } from "@/lib/plugin-frontend-boot-state";
import {
  getRouteOwnerPluginId,
  getThreadRouteThreadId,
} from "@/lib/route-paths";

const PLUGIN_SURFACES = [
  "composer",
  "thread-list",
  "sidebar-navigation",
  "thread-panel-tab",
] as const;

export type PluginSurface = (typeof PLUGIN_SURFACES)[number];

const SIDEBAR_HIDDEN_ON_COMPACT_THREAD_SURFACES = new Set<PluginSurface>([
  "thread-list",
  "sidebar-navigation",
]);

const DEFAULT_SURFACE_PROVIDERS: Record<PluginSurface, string | null> = {
  composer: "bb--composer",
  "thread-list": "thread-list",
  "sidebar-navigation": "navigation",
  "thread-panel-tab": null,
};

const surfaceProviderCache = createLastKnownCache({
  prefix: "bb.plugin-surface-provider",
  version: "2",
  schema: z.object({ pluginId: z.string().min(1).nullable() }),
});

export function expectedSurfaceProviderIds(options?: {
  omitSidebarSurfaces?: boolean;
}): string[] {
  const ids = PLUGIN_SURFACES.flatMap((surface) => {
    if (
      options?.omitSidebarSurfaces &&
      SIDEBAR_HIDDEN_ON_COMPACT_THREAD_SURFACES.has(surface)
    )
      return [];
    const remembered = surfaceProviderCache.read(
      surfaceProviderCache.key(surface),
    );
    const pluginId =
      remembered === null
        ? DEFAULT_SURFACE_PROVIDERS[surface]
        : remembered.pluginId;
    return pluginId === null ? [] : [pluginId];
  });
  return [...new Set(ids)];
}

export function frontendPriorityPluginIds(pathname: string): string[] {
  const routePluginId = getRouteOwnerPluginId(pathname);
  const omitSidebarSurfaces =
    getThreadRouteThreadId(pathname) !== null &&
    getMediaQuerySnapshot(COMPACT_VIEWPORT_QUERY);
  return [
    ...new Set([
      ...(routePluginId === null ? [] : [routePluginId]),
      ...expectedSurfaceProviderIds({ omitSidebarSurfaces }),
    ]),
  ];
}

export function useRememberSurfaceProvider(
  surface: PluginSurface,
  pluginId: string | null,
): void {
  const bootComplete = usePluginFrontendBootComplete();
  useEffect(() => {
    if (pluginId === null && !bootComplete) return;
    const key = surfaceProviderCache.key(surface);
    if (surfaceProviderCache.read(key)?.pluginId !== pluginId) {
      surfaceProviderCache.write(key, { pluginId });
    }
  }, [bootComplete, pluginId, surface]);
}
