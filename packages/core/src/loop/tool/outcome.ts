import {
  createToolMessage,
  createUserMessage,
  type ContentPart,
  type ToolCall,
  type ToolMessage,
  type UserMessage,
} from '#/llm/message';
import { abortedToolOutput } from '#/utils/abort';
import { errorText } from '#/llm/protocol/errors';
import type { ToolDetachAck, ToolExecutionSnapshot, ToolResult } from '#/tool/types';
import type { ToolEventResult } from '../contract/emitted';
import type { AsyncToolOutcome, Cause, ToolCallOutcome } from '../contract/outcome';

export type ToolOutputContent = string | ContentPart[];

export interface ToolResultFields {
  readonly note?: string;
  readonly isError?: boolean;
}

export function hasSettledToolResult(result: ToolResult): boolean {
  if (result.outcome.type === 'success') return true;
  return result.outcome.type === 'failed' &&
    result.outcome.error.phase === 'execute' &&
    result.outcome.error.type !== 'unknown';
}

export function settledToolNote(
  snapshot: ToolExecutionSnapshot<ToolResultFields> | undefined,
): string | undefined {
  if (snapshot === undefined) return undefined;
  const note = snapshot.fields['note'];
  return typeof note === 'string' ? note : undefined;
}

export function settledToolIsError(
  snapshot: ToolExecutionSnapshot<ToolResultFields> | undefined,
): boolean | undefined {
  if (snapshot === undefined) return undefined;
  const isError = snapshot.fields['isError'];
  return typeof isError === 'boolean' ? isError : undefined;
}

export function splitSettledToolContent(
  result: ToolResult,
  note: string | undefined,
): { readonly output: ToolOutputContent; readonly note: string | undefined } {
  const content = result.content;
  const last = content.at(-1);
  const hasNote = note !== undefined && last?.type === 'text' && last.text === note;
  const parts = hasNote ? content.slice(0, -1) : content;
  return { output: joinedTextOrParts(parts), note: hasNote ? note : undefined };
}

export function toolEventResult(
  outcome: ToolCallOutcome,
  snapshot?: ToolExecutionSnapshot<ToolResultFields>,
): ToolEventResult {
  const settled = snapshot?.result;
  const hasResult = settled !== undefined && hasSettledToolResult(settled);
  const toolMessage = outcome.message;
  const { output, note } = settled === undefined
    ? { output: toolMessage.content, note: undefined }
    : splitSettledToolContent(settled, hasResult ? settledToolNote(snapshot) : undefined);
  return {
    output,
    isError: outcome.type !== 'succeeded'
      ? true
      : settled === undefined ? undefined : settledToolIsError(snapshot),
    note,
    durationMs: toolMessage.attributes?.durationMs,
    stopTurn: outcome.stopTurn,
    stopTurnReason: outcome.stopTurnReason,
  };
}

function joinedTextOrParts(parts: readonly ContentPart[]): ToolOutputContent {
  return parts.every((part) => part.type === 'text')
    ? parts.map((part) => part.type === 'text' ? part.text : '').join('')
    : [...parts];
}

export function toolOutcomeMessage(
  toolCall: ToolCall,
  result: ToolResult | ToolDetachAck,
  detached?: true,
): ToolMessage {
  const failed = 'outcome' in result && result.outcome.type !== 'success';
  return createToolMessage(toolCall.id, result.content, {
    source: 'tool',
    isError: failed ? true : undefined,
    detached,
    durationMs: 'durationMs' in result ? result.durationMs : undefined,
  });
}

export function abortedToolOutcome(toolCall: ToolCall, reason?: unknown): ToolCallOutcome {
  const text = abortedToolOutput(toolCall.name, reason);
  const error = {
    outcome: 'aborted' as const,
    type: 'stopped' as const,
    phase: 'execute' as const,
    reason: text,
    data: reason,
  };
  const result: ToolResult = {
    toolCallId: toolCall.id,
    content: [{ type: 'text', text }],
    outcome: { type: 'aborted', error },
  };
  return { type: 'aborted', message: toolOutcomeMessage(toolCall, result), reason };
}

export function blockedToolOutcome(
  toolCall: ToolCall,
  cause: Cause,
  result?: { readonly content: ContentPart[] },
): ToolCallOutcome {
  const content = result?.content ?? [{ type: 'text', text: cause.message ?? cause.reason }];
  return {
    type: 'blocked',
    message: createToolMessage(toolCall.id, content, { source: 'tool', isError: true }),
    cause,
  };
}

export function failedToolOutcome(toolCall: ToolCall, error: unknown): ToolCallOutcome {
  const failure = {
    outcome: 'failed' as const,
    type: 'unknown' as const,
    phase: 'execute' as const,
    reason: errorText(error),
    data: error,
  };
  const result: ToolResult = {
    toolCallId: toolCall.id,
    content: [{ type: 'text', text: errorText(error) }],
    outcome: { type: 'failed', error: failure },
  };
  return { type: 'failed', message: toolOutcomeMessage(toolCall, result), error };
}

export interface ToolCompletionInput {
  readonly toolCall: ToolCall;
  readonly outcome: AsyncToolOutcome;
  readonly result?: ToolResult;
}

export interface ToolCompletionFactory {
  (input: ToolCompletionInput): UserMessage | Promise<UserMessage>;
  onRejected?(error: unknown, input: ToolCompletionInput): UserMessage | Promise<UserMessage>;
}

export function completionMessage(
  toolCall: ToolCall,
  outcome: AsyncToolOutcome,
  result?: ToolResult,
): UserMessage {
  const label = `${toolCall.name} (tool_call_id=${toolCall.id})`;
  const content: ContentPart[] =
    outcome.type === 'succeeded'
      ? [{ type: 'text', text: `[async tool completed] ${label}` }, ...(result?.content ?? [])]
      : outcome.type === 'aborted'
        ? [{ type: 'text', text: `[async tool aborted] ${label}` }]
        : [{ type: 'text', text: `[async tool failed] ${label}\n${errorText(outcome.error)}` }];
  return createUserMessage(content, { source: 'async-tool', toolCallId: toolCall.id });
}

export async function resolveCompletionMessage(
  input: ToolCompletionInput,
  factory?: ToolCompletionFactory,
): Promise<UserMessage> {
  if (factory !== undefined) return factory(input);
  return completionMessage(input.toolCall, input.outcome, input.result);
}
