import { createHash } from "node:crypto";
import type { PluginProviderDeclaration } from "@get-bb/plugin-sdk";
import { z } from "zod";

const PREFIX = "bb-pi-message-v2:";
const messageCheckpoint = z.object({
  startCheckpointId: z.string().min(1).nullable(),
  endCheckpointId: z.string().min(1).nullable(),
  index: z.number().int().nonnegative(),
  count: z.number().int().positive(),
  message: z.discriminatedUnion("role", [
    z.object({ role: z.literal("user") }),
    z.object({
      role: z.literal("assistant"),
      position: z.enum(["at", "before"]),
      digest: z.string().length(64),
    }),
  ]),
});

export const piMessageForkCheckpoint: NonNullable<
  PluginProviderDeclaration["experimental_messageForkCheckpoint"]
> = ({ startCheckpointId, endCheckpointId, index, count, message }) =>
  PREFIX +
  JSON.stringify({
    startCheckpointId,
    endCheckpointId,
    index,
    count,
    message:
      message.role === "user"
        ? message
        : {
            role: message.role,
            position: message.position,
            digest: createHash("sha256").update(message.text).digest("hex"),
          },
  } satisfies z.infer<typeof messageCheckpoint>);

export function piForkTarget(checkpointId: string | undefined) {
  if (checkpointId === undefined) return {};
  if (!checkpointId.startsWith(PREFIX)) return { checkpointId };
  return {
    messageAnchor: messageCheckpoint.parse(
      JSON.parse(checkpointId.slice(PREFIX.length)),
    ),
  };
}
