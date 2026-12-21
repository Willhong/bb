import {
  appendStoredThreadEventInTransaction,
  getStoredForkMessagePosition,
  getLatestThreadSequence,
  copyStoredThreadEventsInTransaction,
  findLastCompletedRootStoredTurn,
  findLastRootStoredTurnStarted,
  classifyStoredProviderThreadClaim,
  getStoredProviderSession,
  listStoredEventRowMetadata,
  listStoredEventRows,
  listStoredTurnCompletedRowsByTurnIds,
  listStoredTurnInputAcceptedRowsByClientRequestIds,
  type StoredEventRow,
  type StoredEventRowMetadata,
  clearThreadForkHistoryCopyMark,
  isThreadCopyingForkHistory,
} from "@bb/db";
import {
  turnScope,
  type Thread,
  type ThreadEvent,
  type ThreadEventType,
} from "@bb/domain";
import type { ProviderRegistration } from "../providers/provider-registry.js";
import type { AppDeps } from "../../types.js";
import { ApiError } from "../../errors.js";
import { parseStoredEvent } from "./thread-data.js";
import { parseStoredTurnRequestEvent } from "./thread-events.js";
import { resolveTurnProviderCheckpointId } from "./thread-edit-message.js";
import type { ThreadForkDescriptor } from "./thread-startup-store.js";

interface ForkHistory {
  historyEndSequence: number;
  afterSequence?: number;
  partialTurnId?: string;
  sourceThreadId: string;
}

export interface ThreadForkPoint {
  descriptor: ThreadForkDescriptor;
  history: ForkHistory | null;
}

function forkPointUnavailable(message: string): never {
  throw new ApiError(400, "fork_source_session_unavailable", message);
}

function forkPointTurnIncomplete(message: string): never {
  throw new ApiError(400, "fork_source_turn_incomplete", message);
}

interface StoredTurnCompletion {
  event: Extract<ThreadEvent, { type: "turn/completed" }>;
  sequence: number;
}

function readTurnCompletion(
  deps: Pick<AppDeps, "db">,
  args: { threadId: string; turnId: string },
): StoredTurnCompletion | null {
  const row = listStoredTurnCompletedRowsByTurnIds(deps.db, {
    threadId: args.threadId,
    turnIds: [args.turnId],
  }).at(-1);
  if (row === undefined) {
    return null;
  }
  const event = parseStoredEvent(row);
  if (event.type !== "turn/completed") {
    throw new Error(`Expected turn/completed event #${row.sequence}`);
  }
  return { event, sequence: row.sequence };
}

function classifyCompletionSession(
  deps: Pick<AppDeps, "db">,
  args: { completion: StoredTurnCompletion; sourceThreadId: string },
): "owned" | "foreign" | "ambiguous" {
  if (args.completion.event.providerThreadId === null) {
    return "foreign";
  }
  const claim = classifyStoredProviderThreadClaim(deps.db, {
    providerThreadId: args.completion.event.providerThreadId,
    threadId: args.sourceThreadId,
  });
  return claim === "unannounced" ? "owned" : claim;
}

function resolveCheckpointForkDescriptor(args: {
  completion: StoredTurnCompletion;
  providerId: string;
  turnId: string;
}): ThreadForkDescriptor | null {
  if (args.completion.event.providerThreadId === null) {
    return null;
  }
  const sourceProviderCheckpointId = resolveTurnProviderCheckpointId({
    providerCheckpointId: args.completion.event.providerCheckpointId,
    providerId: args.providerId,
    turnId: args.turnId,
  });
  if (sourceProviderCheckpointId === null) {
    return null;
  }
  return {
    sourceProviderThreadId: args.completion.event.providerThreadId,
    sourceProviderCheckpointId,
  };
}

type MessageForkCheckpoint = NonNullable<
  ProviderRegistration["messageForkCheckpoint"]
>;

function readForkMessage(
  deps: Pick<AppDeps, "db">,
  threadId: string,
  sequence: number,
  position: "before" | "at",
): {
  row: StoredEventRow;
  message: Parameters<MessageForkCheckpoint>[0]["message"];
} | null {
  const [row] = listStoredEventRows(deps.db, {
    threadId,
    afterSequence: sequence - 1,
    beforeSequence: sequence + 1,
    types: ["client/turn/requested", "turn/input/accepted", "item/completed"],
  });
  if (!row) return null;
  if (position === "before" && row.type !== "item/completed") return null;
  if (row.type === "client/turn/requested") {
    const request = parseStoredTurnRequestEvent(row);
    const accepted = listStoredTurnInputAcceptedRowsByClientRequestIds(
      deps.db,
      {
        threadId,
        afterSequence: sequence,
        clientRequestIds: [request.requestId],
      },
    );
    if (accepted.length !== 1 || !accepted[0]) {
      forkPointTurnIncomplete(
        "Cannot fork from a message without a unique accepted input",
      );
    }
    return { row: accepted[0], message: { role: "user" } };
  }
  if (row.type === "turn/input/accepted") {
    return { row, message: { role: "user" } };
  }
  if (row.itemKind !== null && row.itemKind !== "agentMessage") return null;
  const event = parseStoredEvent(row);
  if (event.type !== "item/completed" || event.item.type !== "agentMessage") {
    return null;
  }
  return {
    row,
    message: { role: "assistant", text: event.item.text, position },
  };
}

function resolveMessageForkPoint(
  deps: Pick<AppDeps, "db">,
  args: { sourceThread: Thread; sourceSeqEnd: number; beforeAnswer: boolean },
  checkpoint: MessageForkCheckpoint,
): ThreadForkPoint | null {
  const { sourceThread } = args;
  const threadId = sourceThread.id;
  const selected = readForkMessage(
    deps,
    threadId,
    args.sourceSeqEnd,
    args.beforeAnswer ? "before" : "at",
  );
  if (!selected) return null;
  const { row, message } = selected;
  const turn = findLastRootStoredTurnStarted(deps.db, {
    threadId,
    atOrBeforeSequence: row.sequence,
  });
  if (
    turn === null ||
    turn.turnId !== row.turnId ||
    row.parentToolCallId !== null
  ) {
    forkPointUnavailable("Cannot fork: the message is outside a root turn");
  }
  const completion = readTurnCompletion(deps, {
    threadId,
    turnId: turn.turnId,
  });

  const inherited =
    row.providerThreadId === null && sourceThread.originKind === "fork";
  const session = inherited
    ? getStoredProviderSession(deps.db, threadId)
    : null;
  const sourceProviderThreadId =
    session?.kind === "owned" ? session.providerThreadId : row.providerThreadId;
  if (
    !sourceProviderThreadId ||
    (!inherited &&
      completion &&
      completion.event.providerThreadId !== sourceProviderThreadId)
  ) {
    forkPointUnavailable(
      "Cannot fork: the message has no matching provider session",
    );
  }
  const claim = classifyStoredProviderThreadClaim(deps.db, {
    threadId,
    providerThreadId: sourceProviderThreadId,
  });
  if (claim === "foreign" || claim === "ambiguous") {
    forkPointUnavailable(
      "Cannot fork: the message's provider session belongs to another thread or is ambiguous",
    );
  }
  const { previousStepSequence, contextBoundary, ...position } =
    getStoredForkMessagePosition(deps.db, {
      threadId,
      role: message.role,
      turnStartSequence: turn.sequence,
      sequence: row.sequence,
      throughSequence: completion?.sequence ?? row.sequence,
    });
  if (position.index >= position.count) {
    forkPointUnavailable("Cannot fork: message position not found");
  }
  const sourceProviderCheckpointId = checkpoint({
    endCheckpointId: completion?.event.providerCheckpointId ?? null,
    ...position,
    message,
  });
  if (
    typeof sourceProviderCheckpointId !== "string" ||
    !sourceProviderCheckpointId.trim()
  ) {
    forkPointUnavailable(
      "Cannot fork: the provider returned an invalid message checkpoint",
    );
  }
  const beforeTurn = message.role === "user" && previousStepSequence === null;
  let historyEndSequence = row.sequence;
  if (args.beforeAnswer) {
    if (previousStepSequence === null) {
      forkPointUnavailable(
        "Cannot fork: no earlier input or tool result for this answer",
      );
    }
    historyEndSequence = previousStepSequence;
  } else if (message.role === "user") {
    historyEndSequence = (beforeTurn ? turn.sequence : row.sequence) - 1;
  }
  return {
    descriptor: { sourceProviderThreadId, sourceProviderCheckpointId },
    history: {
      sourceThreadId: threadId,
      afterSequence: contextBoundary,
      historyEndSequence,
      ...(beforeTurn ? {} : { partialTurnId: turn.turnId }),
    },
  };
}

function resolveAnchoredForkPoint(
  deps: Pick<AppDeps, "db" | "providerRegistry">,
  args: { sourceSeqEnd: number; sourceThread: Thread; beforeAnswer: boolean },
): ThreadForkPoint {
  const checkpoint = deps.providerRegistry.get(
    args.sourceThread.providerId,
  )?.messageForkCheckpoint;
  if (checkpoint) {
    const point = resolveMessageForkPoint(deps, args, checkpoint);
    if (point) return point;
  }
  if (args.beforeAnswer) {
    forkPointUnavailable(
      checkpoint
        ? "Cannot fork: beforeAnswerSeq must identify a completed root assistant message"
        : "This provider does not support forking before an assistant reply",
    );
  }
  const anchor = findLastRootStoredTurnStarted(deps.db, {
    atOrBeforeSequence: args.sourceSeqEnd,
    threadId: args.sourceThread.id,
  });
  if (anchor === null) {
    forkPointUnavailable(
      `Cannot fork at sequence ${args.sourceSeqEnd}: no turn has started at or before it`,
    );
  }
  const completion = readTurnCompletion(deps, {
    threadId: args.sourceThread.id,
    turnId: anchor.turnId,
  });
  if (completion === null) {
    forkPointTurnIncomplete(
      `Cannot fork at sequence ${args.sourceSeqEnd}: the turn containing it has not completed`,
    );
  }
  if (completion.event.providerThreadId === null) {
    forkPointUnavailable(
      `Cannot fork at sequence ${args.sourceSeqEnd}: the turn containing it has no provider session`,
    );
  }
  const completionSession = classifyCompletionSession(deps, {
    completion,
    sourceThreadId: args.sourceThread.id,
  });
  if (completionSession === "foreign") {
    forkPointUnavailable(
      `Cannot fork at sequence ${args.sourceSeqEnd}: the turn containing it is recorded under another thread's provider session`,
    );
  }
  if (completionSession === "ambiguous") {
    forkPointUnavailable(
      `Cannot fork at sequence ${args.sourceSeqEnd}: the turn containing it is recorded under a provider session another thread announced at the same moment`,
    );
  }
  const latestRootTurn = findLastRootStoredTurnStarted(deps.db, {
    threadId: args.sourceThread.id,
  });
  const anchorIsTip = latestRootTurn?.turnId === anchor.turnId;
  const history = {
    historyEndSequence: completion.sequence,
    sourceThreadId: args.sourceThread.id,
  };
  if (
    !deps.providerRegistry.supportsSessionRewind(args.sourceThread.providerId)
  ) {
    if (!anchorIsTip) {
      forkPointUnavailable(
        `Provider ${args.sourceThread.providerId} can only fork at the end of a session, not from an earlier point in it`,
      );
    }
    return {
      descriptor: {
        sourceProviderThreadId: completion.event.providerThreadId,
      },
      history,
    };
  }
  const descriptor = resolveCheckpointForkDescriptor({
    completion,
    providerId: args.sourceThread.providerId,
    turnId: anchor.turnId,
  });
  if (descriptor === null) {
    forkPointUnavailable(
      `Cannot fork at sequence ${args.sourceSeqEnd}: the turn containing it recorded no provider checkpoint`,
    );
  }
  return { descriptor, history };
}

export function resolveThreadForkPoint(
  deps: Pick<AppDeps, "db" | "providerRegistry">,
  args: {
    sourceSeqEnd: number | undefined;
    beforeAnswerSeq: number | undefined;
    sourceThread: Thread;
  },
): ThreadForkPoint | null {
  const sourceSeqEnd = args.beforeAnswerSeq ?? args.sourceSeqEnd;
  if (sourceSeqEnd !== undefined) {
    return resolveAnchoredForkPoint(deps, {
      sourceSeqEnd,
      beforeAnswer: args.beforeAnswerSeq !== undefined,
      sourceThread: args.sourceThread,
    });
  }
  const sourceSession = getStoredProviderSession(deps.db, args.sourceThread.id);
  if (sourceSession.kind === "none") {
    return null;
  }
  if (sourceSession.kind === "invalid") {
    forkPointUnavailable(
      "Cannot fork: the source thread has a stored identity without a valid provider session",
    );
  }
  if (sourceSession.kind === "ambiguous") {
    forkPointUnavailable(
      "Cannot fork: another thread announced the source thread's provider session at the same moment, so bb cannot tell whose it is",
    );
  }
  if (sourceSession.kind === "foreign") {
    forkPointUnavailable(
      "Cannot fork: the source thread's only provider session belongs to another thread",
    );
  }
  const sourceProviderThreadId = sourceSession.providerThreadId;
  const lastCompletedTurn = findLastCompletedRootStoredTurn(deps.db, {
    threadId: args.sourceThread.id,
  });
  const tip: ThreadForkPoint = {
    descriptor: { sourceProviderThreadId },
    history:
      lastCompletedTurn === null
        ? null
        : {
            historyEndSequence: lastCompletedTurn.completedSequence,
            sourceThreadId: args.sourceThread.id,
          },
  };
  if (
    lastCompletedTurn === null ||
    !deps.providerRegistry.supportsSessionRewind(args.sourceThread.providerId)
  ) {
    return tip;
  }
  const latestRootTurn = findLastRootStoredTurnStarted(deps.db, {
    threadId: args.sourceThread.id,
  });
  if (latestRootTurn?.turnId === lastCompletedTurn.turnId) {
    return tip;
  }
  const completion = readTurnCompletion(deps, {
    threadId: args.sourceThread.id,
    turnId: lastCompletedTurn.turnId,
  });
  const descriptor =
    completion === null ||
    classifyCompletionSession(deps, {
      completion,
      sourceThreadId: args.sourceThread.id,
    }) !== "owned"
      ? null
      : resolveCheckpointForkDescriptor({
          completion,
          providerId: args.sourceThread.providerId,
          turnId: lastCompletedTurn.turnId,
        });
  return descriptor === null ? tip : { ...tip, descriptor };
}

/**
 * The events that carry the conversation a fork inherits. Everything else the
 * source recorded is either the source's own bookkeeping (identity,
 * provisioning, usage snapshots, operations), streaming deltas the completed
 * items already fold in, or pending-interaction and goal state that belongs to
 * the source thread alone.
 */
export const INHERITED_EVENT_TYPES = [
  "client/turn/requested",
  "turn/started",
  "turn/input/accepted",
  "item/completed",
  "item/backgroundTask/completed",
  "turn/completed",
  "thread/compacted",
  "system/manager/user_message",
] as const satisfies readonly ThreadEventType[];

function parseAcceptedClientRequestId(row: StoredEventRow): string {
  const event = parseStoredEvent(row);
  if (event.type !== "turn/input/accepted") {
    throw new Error(`Expected turn/input/accepted event #${row.sequence}`);
  }
  return event.clientRequestId;
}

const FORK_HISTORY_SELECTION_PAGE_ROWS = 2_000;

async function listForkSourceRowsInPages<TRow extends { sequence: number }>(
  listPage: (afterSequence: number) => TRow[],
): Promise<TRow[]> {
  const rows: TRow[] = [];
  let afterSequence = 0;
  for (;;) {
    const page = listPage(afterSequence);
    rows.push(...page);
    const last = page.at(-1);
    if (last === undefined || page.length < FORK_HISTORY_SELECTION_PAGE_ROWS) {
      return rows;
    }
    afterSequence = last.sequence;
    await yieldToEventLoop();
  }
}

async function selectInheritedForkEventRows(
  deps: Pick<AppDeps, "db">,
  args: ForkHistory,
): Promise<StoredEventRowMetadata[]> {
  const page = (afterSequence: number) => ({
    afterSequence: Math.max(afterSequence, args.afterSequence ?? 0),
    beforeSequence: args.historyEndSequence + 1,
    limit: FORK_HISTORY_SELECTION_PAGE_ROWS,
    threadId: args.sourceThreadId,
  });
  const rows = await listForkSourceRowsInPages((afterSequence) =>
    listStoredEventRowMetadata(deps.db, {
      ...page(afterSequence),
      types: INHERITED_EVENT_TYPES,
    }),
  );
  const completedTurnIds = new Set<string>();
  if (args.partialTurnId) completedTurnIds.add(args.partialTurnId);
  for (const row of rows) {
    if (row.type === "turn/completed" && row.turnId !== null) {
      completedTurnIds.add(row.turnId);
    }
  }
  const acceptedClientRequestIds = new Set<string>();
  const requestIdsByEventId = new Map<string, string>();
  const requestRows = await listForkSourceRowsInPages((afterSequence) =>
    listStoredEventRows(deps.db, {
      ...page(afterSequence),
      types: ["turn/input/accepted", "client/turn/requested"],
    }),
  );
  for (const row of requestRows) {
    if (row.type === "turn/input/accepted") {
      acceptedClientRequestIds.add(parseAcceptedClientRequestId(row));
    } else if (row.turnId === null) {
      requestIdsByEventId.set(
        row.id,
        parseStoredTurnRequestEvent(row).requestId,
      );
    }
  }
  return rows.filter((row) => {
    if (row.turnId !== null) {
      return completedTurnIds.has(row.turnId);
    }
    if (row.type !== "client/turn/requested") {
      return true;
    }
    const requestId = requestIdsByEventId.get(row.id);
    return requestId !== undefined && acceptedClientRequestIds.has(requestId);
  });
}

const FORK_HISTORY_COPY_BATCH_ROWS = 10;
const FORK_HISTORY_COPY_SLICE_MS = 8;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

export async function copyForkSourceHistory(
  deps: Pick<AppDeps, "db" | "hub">,
  args: ForkHistory & {
    fork: Pick<Thread, "environmentId" | "id">;
  },
): Promise<void> {
  const rows = (await selectInheritedForkEventRows(deps, args)).map((row) => ({
    ...row,
    providerThreadId: null,
  }));
  if (rows.length === 0) {
    clearThreadForkHistoryCopyMark(deps.db, args.fork.id);
    return;
  }
  const firstSequence =
    getLatestThreadSequence(deps.db, { threadId: args.fork.id }) + 1;
  let copied = 0;
  while (copied < rows.length) {
    if (copied > 0) {
      await yieldToEventLoop();
    }
    deps.db.transaction(
      (tx) => {
        if (
          !isThreadCopyingForkHistory(tx, args.fork.id) ||
          getLatestThreadSequence(tx, { threadId: args.fork.id }) !==
            firstSequence + copied - 1
        ) {
          throw new ApiError(
            409,
            "fork_history_changed",
            "The fork was deleted or received other events while its history was being copied",
          );
        }
        const sliceStartedAt = performance.now();
        do {
          const batch = rows.slice(
            copied,
            copied + FORK_HISTORY_COPY_BATCH_ROWS,
          );
          copyStoredThreadEventsInTransaction(tx, {
            rows: batch,
            targetEnvironmentId: args.fork.environmentId,
            targetThreadId: args.fork.id,
          });
          copied += batch.length;
        } while (
          copied < rows.length &&
          performance.now() - sliceStartedAt < FORK_HISTORY_COPY_SLICE_MS
        );
        if (copied === rows.length) {
          if (args.partialTurnId) {
            appendStoredThreadEventInTransaction(tx, {
              createdAt: rows.at(-1)!.createdAt,
              threadId: args.fork.id,
              environmentId: args.fork.environmentId,
              scope: turnScope(args.partialTurnId),
              type: "turn/completed",
              data: { providerThreadId: null, status: "completed" },
            });
          }
          clearThreadForkHistoryCopyMark(tx, args.fork.id);
        }
      },
      { behavior: "immediate" },
    );
  }
  const eventTypes = new Set(rows.map((row) => row.type));
  if (args.partialTurnId) eventTypes.add("turn/completed");
  deps.hub.notifyThread(args.fork.id, ["events-appended"], {
    timelineSequence: getLatestThreadSequence(deps.db, {
      threadId: args.fork.id,
    }),
    eventTypes: [...eventTypes],
  });
}
