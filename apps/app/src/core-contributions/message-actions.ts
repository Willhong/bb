import { toast } from "sonner";
import {
  experimental_MESSAGE_ACTION_GROUPS as GROUPS,
  type ComposerAttachment,
  type ExperimentalMessageActionDataInput,
  type PluginComposerApi,
  type ThreadChatMessageReference,
} from "@get-bb/plugin-sdk";
import {
  definePluginApp,
  experimental_appendQuoteToDraft,
  experimental_copyToClipboard,
  experimental_showErrorToast,
  experimental_useProviders as useProviders,
  experimental_useThread as useThread,
} from "@get-bb/plugin-sdk/app";
import { COMPACT_VIEWPORT_QUERY } from "@bb/shared-ui/hooks/use-compact-viewport";

function copyableText(message: ThreadChatMessageReference): string {
  return message.role === "user" ? message.text.trim() : message.text;
}

function hasCopyableContent(message: ThreadChatMessageReference): boolean {
  return (
    copyableText(message).length > 0 ||
    message.experimental_imageUrls.length > 0
  );
}

async function copyMessage(
  message: ThreadChatMessageReference,
  announceSuccess: boolean,
): Promise<boolean> {
  const text = copyableText(message);
  const imageUrl = message.experimental_imageUrls[0];
  if (
    await experimental_copyToClipboard(
      imageUrl === undefined ? { text } : { text, imageUrl },
    )
  ) {
    if (announceSuccess) toast.success("Copied");
    return true;
  }
  if (
    imageUrl !== undefined &&
    text.length > 0 &&
    (await experimental_copyToClipboard({ text }))
  ) {
    toast.success("Copied text; image could not be copied");
    return true;
  }
  toast.error("Failed to copy");
  return false;
}

function addToChat(
  composer: PluginComposerApi,
  text: string,
  attachments: readonly ComposerAttachment[] = [],
): void {
  if (
    window.matchMedia(COMPACT_VIEWPORT_QUERY).matches &&
    document.activeElement instanceof HTMLElement
  ) {
    document.activeElement.blur();
  }
  composer.replace((current) =>
    experimental_appendQuoteToDraft(current, text, attachments),
  );
  composer.focus();
}

function useForkable({ threadId }: ExperimentalMessageActionDataInput) {
  const { thread } = useThread(threadId);
  const { providers } = useProviders();
  if (!thread || thread.environmentId === null || thread.archivedAt !== null)
    return null;
  const provider = providers.find(
    (candidate) => candidate.id === thread.providerId,
  );
  if (!provider?.capabilities.supportsFork) return null;
  return provider.capabilities.supportsMessageFork ? "message" : "turn";
}

const forksInFlight = new Set<string>();

export default definePluginApp((app) => {
  app.slots.messageAction({
    id: "copyLink",
    title: "Copy link",
    icon: "Link",
    experimental_placement: "menu",
    experimental_group: GROUPS.copy,
    experimental_order: 10,
    experimental_item: ({ message, navigate }) =>
      message.experimental_settled
        ? {
            label: "Copy link",
            async run() {
              const url = new URL(
                navigate.experimental_threadHref(message.threadId, {
                  messageSeq: message.experimental_messageSeq,
                }),
                window.location.origin,
              ).toString();
              if (await experimental_copyToClipboard({ text: url })) {
                toast.success("Message link copied");
              } else {
                toast.error("Failed to copy message link");
              }
            },
          }
        : null,
  });
  app.slots.messageAction({
    id: "copy",
    title: "Copy message",
    icon: "Copy",
    experimental_group: GROUPS.copy,
    experimental_order: 20,
    experimental_item: ({ message }) =>
      hasCopyableContent(message)
        ? {
            label: "Copy message",
            async run({ invokedFrom, confirm }) {
              if (await copyMessage(message, invokedFrom !== "button")) {
                confirm();
              }
            },
          }
        : null,
  });
  app.slots.messageAction({
    id: "edit",
    title: "Edit message",
    icon: "Edit",
    experimental_group: GROUPS.edit,
    experimental_order: 10,
    experimental_item: ({ requestEdit }) =>
      requestEdit === null
        ? null
        : { label: "Edit message", run: () => requestEdit() },
  });
  app.slots.messageAction({
    id: "addToChat",
    title: "Add to chat",
    icon: "MessageSquarePlus",
    experimental_placement: "menu",
    experimental_group: GROUPS.compose,
    experimental_order: 10,
    experimental_item: ({ message, composer }) =>
      composer !== null &&
      (hasCopyableContent(message) ||
        message.experimental_attachments.length > 0)
        ? {
            label: "Add to chat",
            run: () =>
              addToChat(
                composer,
                copyableText(message),
                message.experimental_attachments,
              ),
          }
        : null,
  });
  app.slots.messageAction({
    id: "addSelectionToChat",
    title: "Add to chat",
    icon: "MessageSquarePlus",
    experimental_group: GROUPS.compose,
    experimental_order: 10,
    experimental_selectionItem: ({ selection, composer }) =>
      composer === null
        ? null
        : {
            label: "Add to chat",
            run: () => addToChat(composer, selection.markdown),
          },
  });
  for (const action of [
    { id: "fork", label: "Fork into new thread", order: 10 },
    { id: "forkBeforeAnswer", label: "Fork before this answer", order: 20 },
  ] as const) {
    const beforeAnswer = action.id === "forkBeforeAnswer";
    app.slots.messageAction({
      id: action.id,
      title: action.label,
      icon: "Fork",
      experimental_placement: "menu",
      experimental_group: GROUPS.branch,
      experimental_order: action.order,
      experimental_useData: useForkable,
      experimental_item: ({
        message,
        composer,
        data: forkable,
        sdk,
        navigate,
        experimental_seedForkDraft,
      }) => {
        if (!composer || !forkable) return null;
        if (forkable === "message" && !message.experimental_settled)
          return null;
        if (
          beforeAnswer &&
          (forkable !== "message" || message.role !== "assistant")
        )
          return null;
        if (
          message.role === "user" &&
          (forkable !== "message" || !experimental_seedForkDraft)
        )
          return null;
        const sequence =
          forkable === "message"
            ? message.experimental_messageSeq
            : message.sourceSeqEnd;
        return {
          label: action.label,
          async run() {
            const threadId = message.threadId;
            if (forksInFlight.has(threadId)) return;
            forksInFlight.add(threadId);
            try {
              const fork = await sdk.threads.fork({
                sourceThreadId: threadId,
                ...(beforeAnswer
                  ? { beforeAnswerSeq: sequence }
                  : { sourceSeqEnd: sequence }),
                origin: "app",
              });
              experimental_seedForkDraft?.(fork);
              navigate.toThread(fork.id);
            } catch (error) {
              experimental_showErrorToast({
                error,
                fallbackMessage: "Failed to fork thread.",
              });
            } finally {
              forksInFlight.delete(threadId);
            }
          },
        };
      },
    });
  }
});
