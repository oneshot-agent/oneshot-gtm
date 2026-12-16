import { infiniteQueryOptions, queryOptions, type QueryClient } from "@tanstack/react-query";
import type { RoleGroup, SizeBucket } from "@oneshot-gtm/shared-types";
import { api, getJson } from "./client.ts";
import { IS_DEMO } from "./demo.ts";
import type { ProspectsSearch } from "../lib/prospects-helpers.ts";
import { QUEUE_PAGE_SIZE, queueRequest, type QueueStatusFilter } from "../lib/queue-helpers.ts";
import { hasQueueFilters, loadQueueFilters, type QueueSearch } from "../lib/queueSearch.ts";

/**
 * Shared React Query option factories for route `loader`s and components.
 *
 * Keeping route prefetchers and component hooks on the same keys lets
 * TanStack Router's `defaultPreload: "intent"` warm both the lazy route chunk
 * AND the route's primary API data on link hover/focus before the click lands.
 */

export const homeQueryOptions = () =>
  queryOptions({
    queryKey: ["home"] as const,
    queryFn: api.home,
  });

export const receiptsRecentQueryOptions = () =>
  queryOptions({
    queryKey: ["receipts", "recent"] as const,
    queryFn: () => api.receipts({ limit: 16 }),
  });

export const queueRecentHomeQueryOptions = () =>
  queryOptions({
    queryKey: ["queue", "recent", "home"] as const,
    queryFn: () => api.queue({ limit: 16 }),
  });

export const triggersQueryOptions = () =>
  queryOptions({
    queryKey: ["triggers"] as const,
    queryFn: api.triggers,
  });

export const onboardingQueryOptions = () =>
  queryOptions({
    queryKey: ["onboarding"] as const,
    queryFn: api.onboarding,
  });

export const setupQueryOptions = () =>
  queryOptions({
    queryKey: ["setup"] as const,
    queryFn: () => api.setupStatus(),
  });

export const setupDomainsQueryOptions = () =>
  queryOptions({
    queryKey: ["setup", "domains"] as const,
    queryFn: api.setupDomains,
    staleTime: 60_000,
  });

export const membersQueryOptions = () =>
  queryOptions({
    queryKey: ["members"] as const,
    queryFn: api.members,
  });

export const codeAnswersQueryOptions = () =>
  queryOptions({
    queryKey: ["code-answers", "all"] as const,
    queryFn: () => api.codeAnswers(),
  });

export const linkedInInvitesQueryOptions = () =>
  queryOptions({
    queryKey: ["linkedin-invites"] as const,
    queryFn: api.linkedInInvites,
  });

export const linkedInTouchedQueryOptions = () =>
  queryOptions({
    queryKey: ["linkedin-touched"] as const,
    queryFn: api.linkedInTouched,
  });

export const repliesQueryOptions = () =>
  queryOptions({
    queryKey: ["replies"] as const,
    queryFn: api.replies,
  });

export const meetingsQueryOptions = () =>
  queryOptions({
    queryKey: ["meetings"] as const,
    queryFn: api.meetings,
  });

export const receiptsListQueryOptions = () =>
  queryOptions({
    queryKey: ["receipts", "list"] as const,
    queryFn: () => api.receipts({ limit: 200 }),
  });

export const playsQueryOptions = () =>
  queryOptions({
    queryKey: ["plays"] as const,
    queryFn: api.plays,
  });

export const directMailHistoryQueryOptions = () =>
  queryOptions({
    queryKey: ["direct-mail", "history"] as const,
    queryFn: () => getJson<unknown>("/direct-mail"),
  });

export const cadencesQueryOptions = (showAll: boolean, sinceRun?: number) =>
  queryOptions({
    queryKey: ["cadences", showAll, sinceRun] as const,
    queryFn: () => api.cadences({ all: showAll, ...(sinceRun != null ? { sinceRun } : {}) }),
  });

export const callsQueryOptions = (filter: { role?: RoleGroup; size?: SizeBucket } = {}) =>
  queryOptions({
    queryKey:
      filter.role || filter.size
        ? (["calls", filter.role ?? null, filter.size ?? null] as const)
        : (["calls"] as const),
    queryFn: () =>
      api.calls({
        ...(filter.role ? { role: filter.role } : {}),
        ...(filter.size ? { size: filter.size } : {}),
      }),
  });

export const prospectsQueryOptions = (search: ProspectsSearch) =>
  queryOptions({
    queryKey: ["prospects", search] as const,
    queryFn: () => api.prospectSearch(search),
  });

export const queueInfiniteQueryOptions = (search: QueueSearch) => {
  const statusFilter: QueueStatusFilter = search.status ?? "pending";
  const playFilter = search.play ?? "all";
  const orderOverride = search.order ?? null;
  const showFilter = search.show ?? null;
  const channelFilter = search.channel ?? null;
  const roleFilter = search.role ?? null;
  const sizeFilter = search.size ?? null;
  return infiniteQueryOptions({
    queryKey: [
      "queue",
      statusFilter,
      playFilter,
      orderOverride,
      showFilter,
      channelFilter,
      roleFilter,
      sizeFilter,
    ] as const,
    queryFn: ({ pageParam }) =>
      api.queue(
        queueRequest({
          statusFilter,
          playFilter,
          orderOverride,
          show: showFilter,
          channel: channelFilter,
          role: roleFilter,
          size: sizeFilter,
          limit: QUEUE_PAGE_SIZE,
          offset: pageParam,
        }),
      ),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.hasMore ? last.nextOffset : undefined),
  });
};

export const measureCacQueryOptions = (sinceDays?: number) =>
  queryOptions({
    queryKey: ["measure", "cac", sinceDays] as const,
    queryFn: () => api.measureCac(sinceDays),
  });

export const measureRocsQueryOptions = (sinceDays?: number) =>
  queryOptions({
    queryKey: ["measure", "rocs", sinceDays] as const,
    queryFn: () => api.measureRocs(sinceDays),
  });

export const measureRocsByGoalQueryOptions = (sinceDays?: number) =>
  queryOptions({
    queryKey: ["measure", "rocs-by-goal", sinceDays] as const,
    queryFn: () => api.rocsByGoal(sinceDays),
    staleTime: 30_000,
  });

export const measureSpendSeriesQueryOptions = (sparkDays: number) =>
  queryOptions({
    queryKey: ["measure", "spend-series", sparkDays] as const,
    queryFn: () => api.measureSpendSeries(sparkDays),
    staleTime: 60_000,
  });

export const measureFunnelQueryOptions = (days = 7) =>
  queryOptions({
    queryKey: ["measure", "funnel", days] as const,
    queryFn: () => api.measureFunnel(days),
    staleTime: 60_000,
  });

export const measureLinkedInQueryOptions = (sinceDays?: number, play?: string, stepKind?: string) =>
  queryOptions({
    queryKey: ["measure", "linkedin", sinceDays, play, stepKind] as const,
    queryFn: () =>
      api.measureLinkedIn({
        ...(sinceDays !== undefined ? { sinceDays } : {}),
        ...(play ? { play } : {}),
        ...(stepKind ? { stepKind } : {}),
      }),
    staleTime: 30_000,
  });

export const measureCallsQueryOptions = (sinceDays?: number, play?: string) =>
  queryOptions({
    queryKey: ["measure", "calls", sinceDays, play] as const,
    queryFn: () =>
      api.measureCalls({
        ...(sinceDays !== undefined ? { sinceDays } : {}),
        ...(play ? { play } : {}),
      }),
    staleTime: 30_000,
  });

/**
 * Resolve the effective filters `/queue` will render on arrival (including
 * restored localStorage filters when the link itself carried no search params).
 */
export function effectiveQueueSearch(search: QueueSearch): QueueSearch {
  if (hasQueueFilters(search)) return search;
  const stored = loadQueueFilters();
  return hasQueueFilters(stored) ? stored : search;
}

/** Non-blocking prefetch helpers used by route `loader`s on hover/focus/nav. */
export function prefetchHomeRoute(qc: QueryClient): void {
  void qc.prefetchQuery(homeQueryOptions());
  void qc.prefetchQuery(receiptsRecentQueryOptions());
  void qc.prefetchQuery(queueRecentHomeQueryOptions());
  void qc.prefetchQuery(triggersQueryOptions());
  if (!IS_DEMO) void qc.prefetchQuery(onboardingQueryOptions());
}

export function prefetchQueueRoute(qc: QueryClient, search: QueueSearch): void {
  void qc.prefetchInfiniteQuery(queueInfiniteQueryOptions(effectiveQueueSearch(search)));
  void qc.prefetchQuery(setupQueryOptions());
  void qc.prefetchQuery(triggersQueryOptions());
  void qc.prefetchQuery(linkedInInvitesQueryOptions());
}

export function prefetchSetupRoute(qc: QueryClient): void {
  void qc.prefetchQuery(setupQueryOptions());
  void qc.prefetchQuery(triggersQueryOptions());
  if (!IS_DEMO) void qc.prefetchQuery(onboardingQueryOptions());
  // Kick off independent Wave-2 section queries in parallel with /api/setup so
  // sections don't wait ~2.5s behind /api/setup before even starting their fetches.
  void qc.prefetchQuery(setupDomainsQueryOptions());
  void qc.prefetchQuery(membersQueryOptions());
  if (!IS_DEMO) void qc.prefetchQuery(codeAnswersQueryOptions());
  void qc.prefetchQuery(linkedInInvitesQueryOptions());
  void qc.prefetchQuery(linkedInTouchedQueryOptions());
}

export function prefetchMeasureRoute(qc: QueryClient): void {
  void qc.prefetchQuery(measureCacQueryOptions(undefined));
  void qc.prefetchQuery(measureRocsQueryOptions(undefined));
  void qc.prefetchQuery(measureRocsByGoalQueryOptions(undefined));
  void qc.prefetchQuery(measureSpendSeriesQueryOptions(30));
  void qc.prefetchQuery(measureFunnelQueryOptions(7));
  void qc.prefetchQuery(measureLinkedInQueryOptions(undefined, undefined, undefined));
  if (!IS_DEMO) void qc.prefetchQuery(measureCallsQueryOptions(undefined, undefined));
}

export function prefetchCadencesRoute(qc: QueryClient, sinceRun?: number): void {
  void qc.prefetchQuery(cadencesQueryOptions(false, sinceRun));
  void qc.prefetchQuery(directMailHistoryQueryOptions());
  void qc.prefetchQuery(linkedInInvitesQueryOptions());
}
