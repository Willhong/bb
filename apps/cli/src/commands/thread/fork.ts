import { outputJson } from "../../command-result.js";
import { Command } from "commander";
import { threadVisibilitySchema, type Thread } from "@bb/domain";
import type { EnvironmentArgs } from "@bb/server-contract";
import { action } from "../../action.js";
import { createCliBbSdk } from "../../client.js";
import { resolveExplicitIdFlag } from "../../context-env.js";
import { resolveTextInput, TEXT_FILE_HELP_SUFFIX } from "../../text-input.js";
import { prependErrorContext } from "../helpers.js";
import {
  addPromptAttachmentOptions,
  preparePromptInputs,
  type PromptAttachmentOptions,
  parsePermissionMode,
  PERMISSION_MODE_HELP,
} from "./helpers.js";
import {
  buildSpawnEnvironment,
  looksLikePath,
  resolveSpawnEnvironmentValue,
} from "./spawn.js";

interface ThreadForkCommandOptions extends PromptAttachmentOptions {
  agentContextSeed?: string;
  baseBranch?: string;
  beforeAnswer?: string;
  environment?: string;
  json?: boolean;
  newEnvironment?: string;
  permissionMode?: string;
  prompt?: string;
  promptFile?: string;
  sourceSeqEnd?: string;
  title?: string;
  lifecycleOwnerThread?: string;
  visibility?: string;
}

function parseSourceSeqEnd(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error("--source-seq-end must be a non-negative integer.");
  }
  return parsed;
}

function parseBeforeAnswer(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error("--before-answer must be a positive message sequence.");
  }
  return Number(value);
}

async function resolveForkSourceHostId(
  sdk: ReturnType<typeof createCliBbSdk>,
  sourceThreadId: string,
): Promise<string> {
  const sourceThread = await sdk.threads.get({ threadId: sourceThreadId });
  if (sourceThread.environmentId === null) {
    throw new Error("Source thread has no environment.");
  }
  const sourceEnvironment = await sdk.environments.get({
    environmentId: sourceThread.environmentId,
  });
  return sourceEnvironment.hostId;
}

function describeForkEnvironment(
  environment: EnvironmentArgs | undefined,
): string {
  if (environment === undefined) return "source environment";
  if (environment.type === "reuse") return environment.environmentId;
  if (environment.workspace.type === "managed-worktree") {
    return "new worktree";
  }
  if (environment.workspace.type === "personal") return "new personal";
  return environment.workspace.path ?? "host project source";
}

export function registerForkCommand(
  parent: Command,
  getUrl: () => string,
): void {
  const fork = parent
    .command("fork <source-thread-id>")
    .description("Fork a thread at its tip or a source event sequence")
    .option(
      "--lifecycle-owner-thread <id>",
      "Archive/delete this thread with its lifecycle owner",
    )
    .option("--prompt <prompt>", "Optional first prompt; omit for an idle fork")
    .option(
      "--prompt-file <path>",
      `Read the first prompt from a file instead of --prompt; ${TEXT_FILE_HELP_SUFFIX}`,
    )
    .option(
      "--title <title>",
      'Thread title; idle forks default to the numbered source title, e.g. "(1) foo"',
    )
    .option(
      "--source-seq-end <seq>",
      "Fork at this event sequence (Pi: before a user message or through an assistant reply, otherwise at the turn boundary)",
    )
    .option(
      "--before-answer <seq>",
      "Fork before this assistant message and its reasoning, keeping earlier tool results (Pi only)",
    )
    .option(
      "--environment <id-or-path>",
      "Existing environment ID or unmanaged folder path",
    )
    .option(
      "--new-environment <kind>",
      "Create a fresh environment of the given kind (personal or worktree)",
    )
    .option(
      "--base-branch <branch>",
      "Base branch or ref; a named branch uses origin/<name> unless local has commits it lacks (use refs/heads/<name> to force local)",
    )
    .option("--permission-mode <mode>", PERMISSION_MODE_HELP)
    .option("--visibility <visibility>", "Thread visibility: visible or hidden")
    .option(
      "--agent-context-seed <text>",
      "Persist agent-only context on the fork start",
    );
  addPromptAttachmentOptions(fork)
    .option("--json", "Print machine-readable JSON output")
    .action(
      action(
        async (sourceThreadIdValue: string, opts: ThreadForkCommandOptions) => {
          const sourceThreadId = resolveExplicitIdFlag({
            flagName: "source thread ID",
            value: sourceThreadIdValue,
          });
          if (!sourceThreadId) {
            throw new Error("Source thread ID is required.");
          }
          const prompt = await resolveTextInput({
            file: opts.promptFile,
            fileLabel: "--prompt-file",
            inline: opts.prompt,
            inlineLabel: "--prompt <prompt>",
          });
          const sourceSeqEnd = parseSourceSeqEnd(opts.sourceSeqEnd);
          const beforeAnswerSeq = parseBeforeAnswer(opts.beforeAnswer);
          if (sourceSeqEnd !== undefined && beforeAnswerSeq !== undefined) {
            throw new Error(
              "Choose either --before-answer or --source-seq-end.",
            );
          }
          const permissionMode = parsePermissionMode(opts.permissionMode);
          const visibility =
            opts.visibility === undefined
              ? undefined
              : threadVisibilitySchema.parse(opts.visibility);
          const environmentValue = resolveSpawnEnvironmentValue(
            opts.environment,
          );

          let thread: Thread;
          let environment: EnvironmentArgs | undefined;
          try {
            const sdk = createCliBbSdk(getUrl());
            const input = await preparePromptInputs({
              sdk,
              target: { threadId: sourceThreadId },
              message: prompt,
              attachments: opts,
            });
            const needsHostId =
              Boolean(opts.newEnvironment) ||
              (environmentValue !== undefined &&
                looksLikePath(environmentValue));
            const hostId = needsHostId
              ? await resolveForkSourceHostId(sdk, sourceThreadId)
              : null;
            if (
              environmentValue === undefined &&
              opts.newEnvironment === undefined &&
              opts.baseBranch === undefined
            ) {
              environment = undefined;
            } else {
              const builtEnvironment = buildSpawnEnvironment({
                defaultPersonalWorkspace: false,
                environmentValue,
                newEnvironmentKind: opts.newEnvironment,
                hostId,
                baseBranch: opts.baseBranch,
              });
              if (
                builtEnvironment.type === "project-default" ||
                builtEnvironment.type === "provider"
              ) {
                throw new Error(
                  "Fork environment flags resolved no environment",
                );
              }
              environment = builtEnvironment;
            }
            thread = await sdk.threads.fork({
              sourceThreadId,
              ...(opts.lifecycleOwnerThread !== undefined
                ? { lifecycleOwnerThreadId: opts.lifecycleOwnerThread }
                : {}),
              origin: "cli",
              ...(environment === undefined ? {} : { environment }),
              ...(input.length === 0 ? {} : { input }),
              ...(sourceSeqEnd === undefined ? {} : { sourceSeqEnd }),
              ...(beforeAnswerSeq === undefined ? {} : { beforeAnswerSeq }),
              ...(opts.title === undefined ? {} : { title: opts.title }),
              ...(permissionMode === undefined ? {} : { permissionMode }),
              ...(visibility === undefined ? {} : { visibility }),
              ...(opts.agentContextSeed === undefined
                ? {}
                : {
                    agentContextSeed: [
                      {
                        type: "text",
                        text: opts.agentContextSeed,
                        mentions: [],
                        visibility: "agent-only" as const,
                      },
                    ],
                  }),
            });
          } catch (error: unknown) {
            throw prependErrorContext(
              `Failed to fork thread ${sourceThreadId}`,
              error,
            );
          }

          if (outputJson(opts, thread)) return;
          console.log(`Thread forked: ${thread.id}`);
          console.log(`Source: ${sourceThreadId}`);
          console.log(`Status: ${thread.status}`);
          console.log(`Environment: ${describeForkEnvironment(environment)}`);
          if (thread.visibility === "hidden") {
            console.log("Visibility: hidden");
          }
        },
      ),
    );
}
