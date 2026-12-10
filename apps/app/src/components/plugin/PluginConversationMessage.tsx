import { useId } from "react";
import type { MarkdownProps } from "@get-bb/plugin-sdk";
import { ConversationMessageContent } from "@/components/thread/timeline/ConversationMessageContent";
import { WithoutThreadTimelineNavigation } from "@/components/thread/timeline/ThreadTimelineNavigationContext";
import type { ThreadTimelineMessageAction } from "@/components/thread/timeline/types";
import { copyToClipboardWithToast } from "@/lib/clipboard";

export function PluginConversationMessage({
  role,
  text,
  timestamp,
}: NonNullable<MarkdownProps["experimental_chatMessage"]> & { text: string }) {
  const id = useId();
  const copyText = role === "user" ? text.trim() : text;
  const actions: ThreadTimelineMessageAction[] = copyText
    ? [
        {
          key: "copy",
          pluginId: "bb--core",
          icon: "Copy",
          label: "Copy message",
          placement: "inline",
          disabled: false,
          async run(invokedFrom, confirm) {
            if (
              await copyToClipboardWithToast(copyText, {
                successMessage: invokedFrom === "button" ? null : "Copied",
              })
            )
              confirm?.();
          },
        },
      ]
    : [];
  return (
    <WithoutThreadTimelineNavigation>
      {role === "user" ? (
        <ConversationMessageContent
          role="user"
          text={text}
          timestamp={timestamp}
          attachments={null}
          actions={actions}
          initiator="user"
          mentions={[]}
          senderThreadId={null}
          senderThreadTitle={null}
          senderIsPluginSideChat={false}
          systemMessageKind="unlabeled"
          systemMessageSubject={null}
          turnRequest={{
            kind: "message",
            status: "accepted",
            isGrouped: false,
          }}
        />
      ) : (
        <ConversationMessageContent
          role="assistant"
          id={id}
          turnId={null}
          text={text}
          timestamp={timestamp}
          attachments={null}
          actions={actions}
          streaming={false}
          showActions
          mobileActionDisplay="overflow"
        />
      )}
    </WithoutThreadTimelineNavigation>
  );
}
