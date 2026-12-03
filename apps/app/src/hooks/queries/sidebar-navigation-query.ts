import {
  queryOptions,
  replaceEqualDeep,
  useQuery,
} from "@tanstack/react-query";
import { useCallback } from "react";
import { PERSONAL_PROJECT_ID, type ThreadListEntry } from "@bb/domain";
import {
  DEFAULT_SIDEBAR_THREAD_PAGE_LIMIT,
  type SidebarBootstrapResponse,
} from "@bb/server-contract";
import { listSidebarNavigationThreads } from "@/hooks/cache-owners/query-cache";
import { apiClient } from "@/lib/api-server";
import { request } from "@/lib/api";
import {
  useEnvironmentListRealtimeSubscription,
  useHostListRealtimeSubscription,
  useProjectListRealtimeSubscription,
  useThreadListRealtimeSubscription,
} from "@/hooks/useRealtimeSubscription";
import type { QueryOptions } from "./query-helpers";
import { useSystemConfig } from "./system-queries";
import {
  compactSidebarNavigationQueryKey,
  sidebarNavigationQueryKey,
} from "./query-keys";
import { REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY } from "./query-policies";
import {
  readCachedSidebarBootstrap,
  readCachedCompactSidebarBootstrap,
  writeCachedCompactSidebarBootstrap,
  writeCachedSidebarBootstrap,
} from "@/lib/sidebar-bootstrap-cache";

interface SidebarBootstrapRevalidation {
  etag: string;
  response: SidebarBootstrapResponse;
}

const lastSidebarBootstraps = new Map<string, SidebarBootstrapRevalidation>();

export function resetSidebarNavigationRevalidationForTest(): void {
  lastSidebarBootstraps.clear();
}

function sidebarBootstrapRevalidationKey(
  query: { view: "compact"; limit?: string; attention?: "ids" } | undefined,
): string {
  if (!query) return "full";
  return `compact|${query.limit ?? ""}|${query.attention ?? ""}`;
}

function sidebarBootstrapQuery(compact: boolean, limit: number) {
  return compact
    ? {
        view: "compact" as const,
        ...(limit === DEFAULT_SIDEBAR_THREAD_PAGE_LIMIT
          ? {}
          : { limit: String(limit) }),
        ...(typeof window !== "undefined" &&
        window.bbDesktop?.setAttentionThreads !== undefined
          ? { attention: "ids" as const }
          : {}),
      }
    : undefined;
}

function lastSidebarBootstrapResponse(
  compact: boolean,
  limit: number,
): SidebarBootstrapResponse | undefined {
  return lastSidebarBootstraps.get(
    sidebarBootstrapRevalidationKey(sidebarBootstrapQuery(compact, limit)),
  )?.response;
}

async function fetchSidebarNavigation(
  signal?: AbortSignal,
  compact = false,
  limit = DEFAULT_SIDEBAR_THREAD_PAGE_LIMIT,
): Promise<SidebarBootstrapResponse> {
  const query = sidebarBootstrapQuery(compact, limit);
  const key = sidebarBootstrapRevalidationKey(query);
  const previous = lastSidebarBootstraps.get(key) ?? null;
  const res: Response = await apiClient["sidebar-bootstrap"].$get(
    query ? { query } : undefined,
    {
      headers: previous ? { "If-None-Match": previous.etag } : undefined,
      init: { cache: "no-cache", signal },
    },
  );
  if (res?.status === 304 && previous !== null) {
    return previous.response;
  }

  const etag = res?.ok ? (res.headers?.get("etag") ?? null) : null;
  if (etag !== null && previous?.etag === etag) {
    void res.body?.cancel?.().catch(() => {});
    return previous.response;
  }

  const response = await request<SidebarBootstrapResponse>(
    Promise.resolve(res),
  );
  signal?.throwIfAborted();
  if (etag === null) lastSidebarBootstraps.delete(key);
  else lastSidebarBootstraps.set(key, { etag, response });
  return response;
}

function shareSidebarNavigationData(
  previous: unknown,
  incoming: unknown,
): unknown {
  for (const bootstrap of lastSidebarBootstraps.values()) {
    if (bootstrap.response === incoming) {
      bootstrap.response = replaceEqualDeep(previous, bootstrap.response);
      return bootstrap.response;
    }
  }
  return replaceEqualDeep(previous, incoming);
}

interface SidebarNavigationOptions extends QueryOptions {
  view?: "full" | "compact";
  limit?: number;
}

export function useSidebarNavigation(options?: SidebarNavigationOptions) {
  const requested = options?.enabled ?? true;
  const wantsCompact = options?.view !== "full";
  const limit = options?.limit ?? DEFAULT_SIDEBAR_THREAD_PAGE_LIMIT;
  const replayCompact = limit === DEFAULT_SIDEBAR_THREAD_PAGE_LIMIT;
  const config = useSystemConfig({ enabled: requested && wantsCompact });
  const waitingForExperiment = wantsCompact && config.isPending;
  const compact =
    wantsCompact && config.data?.experiments.sidebarPagination === true;
  const enabled = requested && !waitingForExperiment;
  useEnvironmentListRealtimeSubscription({ enabled });
  useHostListRealtimeSubscription({ enabled });
  useProjectListRealtimeSubscription({ enabled });
  useThreadListRealtimeSubscription({ enabled });

  return useQuery<SidebarBootstrapResponse>({
    queryKey:
      compact || waitingForExperiment
        ? compactSidebarNavigationQueryKey(limit)
        : sidebarNavigationQueryKey(),
    queryFn: async ({ signal }) => {
      const previousResponse = lastSidebarBootstrapResponse(compact, limit);
      const response = await fetchSidebarNavigation(signal, compact, limit);
      if (response !== previousResponse) {
        if (!compact) writeCachedSidebarBootstrap(response);
        else if (replayCompact) writeCachedCompactSidebarBootstrap(response);
      }
      return response;
    },
    structuralSharing: shareSidebarNavigationData,
    enabled,
    ...REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY,
    placeholderData: () => {
      if (!requested || waitingForExperiment) return undefined;
      if (!compact) return readCachedSidebarBootstrap() ?? undefined;
      return replayCompact
        ? (readCachedCompactSidebarBootstrap() ?? undefined)
        : undefined;
    },
  });
}

export function useProjectDisplayName(
  projectId: string | undefined,
): string | undefined {
  const { data } = useSidebarNavigation({ enabled: Boolean(projectId) });
  if (!data || !projectId) {
    return undefined;
  }
  if (projectId === PERSONAL_PROJECT_ID) {
    return data.personalProject.name;
  }
  return data.projects.find((project) => project.id === projectId)?.name;
}

export interface SidebarNavigationThreadSelection<T> {
  data: T | undefined;
  isBootstrapPending: boolean;
}

export function sidebarNavigationThreadSelectionQueryOptions<T>(
  selectFromNavigation: (navigation: SidebarBootstrapResponse) => T,
) {
  return queryOptions<SidebarBootstrapResponse, Error, T>({
    queryKey: sidebarNavigationQueryKey(),
    queryFn: ({ signal }) => fetchSidebarNavigation(signal),
    structuralSharing: shareSidebarNavigationData,
    ...REALTIME_OWNED_STATIC_CACHE_QUERY_POLICY,
    enabled: false,
    select: selectFromNavigation,
  });
}

export function toSidebarNavigationThreadSelection<T>(result: {
  data: T | undefined;
  isFetching: boolean;
}): SidebarNavigationThreadSelection<T> {
  const data = result.data;
  return {
    data,
    isBootstrapPending: data === undefined && result.isFetching,
  };
}

export function useSidebarNavigationThreadSelection<T>(
  select: (threads: ThreadListEntry[]) => T,
): SidebarNavigationThreadSelection<T> {
  const selectFromNavigation = useCallback(
    (navigation: SidebarBootstrapResponse) =>
      select(listSidebarNavigationThreads(navigation)),
    [select],
  );
  return toSidebarNavigationThreadSelection(
    useQuery(
      sidebarNavigationThreadSelectionQueryOptions(selectFromNavigation),
    ),
  );
}
