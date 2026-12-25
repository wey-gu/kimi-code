import { describe, expect, it } from 'vitest';

import {
  createAssistantMessage,
  createUserMessage,
  type ContentPart,
  type Message,
  type ToolCall,
} from '#/llm/message';
import type { LoopToolContext, LoopToolExecutor } from '#/loop/create-loop';
import { CRASHED } from '#/loop/contract/outcome';
import { createLoop, type Loop, type LoopEmitted } from '#/loop/index';
import { ToolExecutor, textToolContent } from '#/tool/tool-executor';
import type { ToolExecutionHandler, ToolReturn } from '#/tool/types';
import { deferred, done, fullRequester } from './helpers';

type ToolEndedEvent = Extract<LoopEmitted, { type: 'tool.ended' }>;

const text = (value: string): ContentPart => ({ type: 'text', text: value });
const image: ContentPart = { type: 'image_url', imageUrl: { url: 'data:image/png;base64,AAAA' } };
const call = (id: string, name: string, args = '{}'): ToolCall => ({ type: 'function', id, name, arguments: args });

function recordEvents(loop: ReturnType<typeof createLoop>): LoopEmitted[] {
  const events: LoopEmitted[] = [];
  loop.subscribe((event) => events.push(event));
  return events;
}

function toolEnded(events: readonly LoopEmitted[], toolCallId: string): ToolEndedEvent {
  const ended = events.find((event): event is ToolEndedEvent => event.type === 'tool.ended' && event.toolCallId === toolCallId);
  expect(ended).toBeDefined();
  return ended!;
}

describe('loop tool.ended.result', () => {
  it('emits prepared display on tool.started and joins plain-text output on success', async () => {
    const executor = new ToolExecutor<LoopToolContext>([
      {
        name: 'echo',
        description: 'echo',
        parameters: { type: 'object' },
        prepare: () => ({ type: 'execute', prepared: { display: { kind: 'command', command: 'echo hi' } } }),
        execute: async () => ({ content: [text('hello '), text('world')], durationMs: 7 }),
      },
    ]);
    let step = 0;
    const loop = createLoop({
      requester: fullRequester(() => (++step === 1 ? done('', { toolCalls: [call('c_echo', 'echo')] }) : done('final'))),
      executor,
    });
    const events = recordEvents(loop);
    try {
      await expect(loop.runTurn(createUserMessage('hi'))).resolves.toMatchObject({ type: 'done' });
      const started = events.find((event) => event.type === 'tool.started');
      expect(started).toMatchObject({ display: { kind: 'command', command: 'echo hi' } });

      const ended = toolEnded(events, 'c_echo');
      expect(ended.outcome.type).toBe('succeeded');
      expect(ended.outcome.message.content).toEqual([text('hello '), text('world')]);
      expect(ended.result).toStrictEqual({
        output: 'hello world',
        isError: undefined,
        note: undefined,
        durationMs: 7,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
    } finally {
      await loop.close();
    }
  });

  it('accepts custom executors annotated with default or broad handler generics', async () => {
    const inner = new ToolExecutor<LoopToolContext>([
      {
        name: 'annotated',
        description: 'annotated',
        parameters: { type: 'object' },
        prepare: () => ({ type: 'execute', prepared: { display: { kind: 'custom' } } }),
        execute: async (ctx) => {
          ctx.set({ note: 'done note', isError: false });
          return { content: [text('payload'), text('done note')], durationMs: 5 };
        },
      },
    ]);
    const executors: Record<string, LoopToolExecutor> = {
      default: {
        execute(toolCall, context): ToolExecutionHandler {
          return inner.execute(toolCall, context);
        },
      },
      record: {
        execute(toolCall, context): ToolExecutionHandler<Record<string, unknown>> {
          return inner.execute(toolCall, context);
        },
      },
      any: {
        execute(toolCall, context): ToolExecutionHandler<any, any> {
          return inner.execute(toolCall, context);
        },
      },
    };
    for (const [label, executor] of Object.entries(executors)) {
      let step = 0;
      const loop = createLoop({
        requester: fullRequester(() => (++step === 1 ? done('', { toolCalls: [call('c_custom', 'annotated')] }) : done('final'))),
        executor,
      });
      const events = recordEvents(loop);
      try {
        await expect(loop.runTurn(createUserMessage(label))).resolves.toMatchObject({ type: 'done' });
        expect(events.find((event) => event.type === 'tool.started')).toMatchObject({ display: { kind: 'custom' } });
        const ended = toolEnded(events, 'c_custom');
        expect(ended.outcome.message.content).toEqual([text('payload'), text('done note')]);
        expect(ended.result).toStrictEqual({
          output: 'payload',
          isError: false,
          note: 'done note',
          durationMs: 5,
          stopTurn: undefined,
          stopTurnReason: undefined,
        });
      } finally {
        await loop.close();
      }
    }
  });

  it('strips a trailing note from result while keeping media parts and the full tool message for the model', async () => {
    const executor = new ToolExecutor<LoopToolContext>([
      {
        name: 'screenshot',
        description: 'screenshot',
        parameters: { type: 'object' },
        execute: async (ctx) => {
          ctx.set({ note: 'image captured' });
          return { content: [text('shot'), image, text('image captured')] };
        },
      },
    ]);
    const requests: (readonly Message[])[] = [];
    let step = 0;
    const loop = createLoop({
      requester: fullRequester((request) => {
        requests.push(request.content.messages);
        return ++step === 1 ? done('', { toolCalls: [call('c_img', 'screenshot')] }) : done('seen');
      }),
      executor,
    });
    const events = recordEvents(loop);
    try {
      await expect(loop.runTurn(createUserMessage('capture'))).resolves.toMatchObject({ type: 'done' });
      const ended = toolEnded(events, 'c_img');
      expect(ended.result).toStrictEqual({
        output: [text('shot'), image],
        isError: undefined,
        note: 'image captured',
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
      const modelContent = [text('shot'), image, text('image captured')];
      expect(ended.outcome.message.content).toEqual(modelContent);
      expect(requests[1]?.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'c_img', content: modelContent });
    } finally {
      await loop.close();
    }
  });

  it('preserves explicit isError false with stopTurn fields and reports returned execution failures as errors', async () => {
    const executor = new ToolExecutor<LoopToolContext>([
      {
        name: 'soft_fail',
        description: 'soft fail',
        parameters: { type: 'object' },
        execute: async (ctx) => {
          ctx.set({ isError: false });
          return { content: [text('recoverable')], stopTurn: true, stopTurnReason: 'handled' };
        },
      },
      {
        name: 'hard_fail',
        description: 'hard fail',
        parameters: { type: 'object' },
        execute: async () => ({ content: [text('bad '), text('output')], outcome: 'failed', reason: 'boom', durationMs: 3 }),
      },
    ]);
    let step = 0;
    const loop = createLoop({
      requester: fullRequester(() => {
        step += 1;
        if (step === 1) return done('', { toolCalls: [call('c_soft', 'soft_fail')] });
        if (step === 2) return done('', { toolCalls: [call('c_hard', 'hard_fail')] });
        return done('after failure');
      }),
      executor,
    });
    const events = recordEvents(loop);
    try {
      await expect(loop.runTurn(createUserMessage('run soft'))).resolves.toMatchObject({ type: 'done' });
      expect(toolEnded(events, 'c_soft').result).toStrictEqual({
        output: 'recoverable',
        isError: false,
        note: undefined,
        durationMs: undefined,
        stopTurn: true,
        stopTurnReason: 'handled',
      });

      await expect(loop.runTurn(createUserMessage('run hard'))).resolves.toMatchObject({ type: 'done' });
      const hard = toolEnded(events, 'c_hard');
      expect(hard.outcome.type).toBe('failed');
      expect(hard.result).toStrictEqual({
        output: 'bad output',
        isError: true,
        note: undefined,
        durationMs: 3,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
    } finally {
      await loop.close();
    }
  });

  it('gates note stripping behind hasSettledToolResult while keeping outcome stopTurn fields', async () => {
    const executor = new ToolExecutor<LoopToolContext>(
      [
        {
          name: 'vetoed',
          description: 'vetoed',
          parameters: { type: 'object' },
          execute: async () => ({ content: textToolContent('unreachable') }),
        },
        {
          name: 'thrown',
          description: 'thrown',
          parameters: { type: 'object' },
          execute: async () => {
            throw new Error('kaboom');
          },
        },
      ],
      {
        hook: {
          permitting: (ctx) => {
            if (ctx.call.name !== 'vetoed') return undefined;
            return {
              reject: 'denied',
              result: {
                content: [text('denied'), text('raw note')],
                stopTurn: true,
                stopTurnReason: 'gated',
              },
            };
          },
          afterExecute: (ctx) => {
            if (ctx.call.name === 'vetoed') ctx.set({ note: 'raw note' });
            return undefined;
          },
        },
      },
    );
    let step = 0;
    const loop = createLoop({
      requester: fullRequester(() => {
        step += 1;
        if (step === 1) return done('', { toolCalls: [call('c_veto', 'vetoed')] });
        if (step === 2) return done('', { toolCalls: [call('c_thrown', 'thrown')] });
        return done('done');
      }),
      executor,
    });
    const events = recordEvents(loop);
    try {
      await expect(loop.runTurn(createUserMessage('run vetoed'))).resolves.toMatchObject({ type: 'done' });
      const vetoed = toolEnded(events, 'c_veto');
      expect(vetoed.outcome.type).toBe('failed');
      expect(vetoed.result).toStrictEqual({
        output: 'deniedraw note',
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: true,
        stopTurnReason: 'gated',
      });

      await expect(loop.runTurn(createUserMessage('run thrown'))).resolves.toMatchObject({ type: 'done' });
      const thrown = toolEnded(events, 'c_thrown');
      expect(thrown.outcome.type).toBe('failed');
      expect(thrown.result).toStrictEqual({
        output: 'Tool "thrown" failed: kaboom',
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
    } finally {
      await loop.close();
    }
  });

  it('uses detach acknowledgement parts as output with undefined error fields', async () => {
    const started = deferred();
    const release = deferred();
    const executor = new ToolExecutor<LoopToolContext>([
      {
        name: 'bg_work',
        description: 'bg work',
        parameters: { type: 'object' },
        execute: async () => {
          started.resolve();
          await release.promise;
          return { content: textToolContent('bg done') };
        },
      },
    ]);
    let step = 0;
    const loop = createLoop({
      requester: fullRequester(() => (++step === 1 ? done('', { toolCalls: [call('c_bg', 'bg_work')] }) : done('after bg'))),
      executor,
    });
    const events = recordEvents(loop);
    try {
      const detached = loop.wait('tool.ended', { match: (event) => event.toolCallId === 'c_bg' && event.detached });
      const running = loop.runTurn(createUserMessage('start bg'));
      await started.promise;
      loop.detachTool('c_bg', 'moved to bg');
      await detached;

      const ended = toolEnded(events, 'c_bg');
      expect(ended.outcome.type).toBe('succeeded');
      expect(ended.result).toStrictEqual({
        output: [text('moved to bg')],
        isError: undefined,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
      release.resolve();
      await running;
    } finally {
      release.resolve();
      await loop.close();
    }
  });

  it('marks blocked tool batches as errors without a handler', async () => {
    let step = 0;
    const loop = createLoop({
      requester: fullRequester(() => (++step === 1 ? done('', { toolCalls: [call('c_blocked', 'any_tool')] }) : done('after block'))),
      executor: new ToolExecutor([]),
      hook: {
        'tool.batch-starting': () => ({
          blocked: { by: 'policy', reason: 'blocked', message: 'batch denied' },
        }),
      },
    });
    const events = recordEvents(loop);
    try {
      await loop.runTurn(createUserMessage('blocked batch'));
      const ended = toolEnded(events, 'c_blocked');
      expect(ended.taskId).toBeUndefined();
      expect(ended.outcome.type).toBe('blocked');
      expect(ended.result).toStrictEqual({
        output: [text('batch denied')],
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
    } finally {
      await loop.close();
    }
  });

  it('joins settled content for graceful aborts and keeps message parts for unstarted and force aborts', async () => {
    const slowStarted = deferred();
    const stuckStarted = deferred();
    const never = deferred<ToolReturn>();
    const executor = new ToolExecutor<LoopToolContext>([
      {
        name: 'slow',
        description: 'slow',
        parameters: { type: 'object' },
        execute: async (ctx) => {
          slowStarted.resolve();
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) resolve();
            else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return { content: [text('partial '), text('output')] };
        },
      },
      {
        name: 'early',
        description: 'early',
        parameters: { type: 'object' },
        execute: () => never.promise,
      },
      {
        name: 'stuck',
        description: 'stuck',
        parameters: { type: 'object' },
        execute: async () => {
          stuckStarted.resolve();
          return never.promise;
        },
      },
    ]);
    let mode: 'slow' | 'early' | 'stuck' = 'slow';
    const steps = { slow: 0, early: 0, stuck: 0 };
    const loop: Loop = createLoop({
      requester: fullRequester(() => {
        steps[mode] += 1;
        return steps[mode] === 1 ? done('', { toolCalls: [call(`c_${mode}`, mode)] }) : done(`${mode} settled`);
      }),
      executor,
      hook: {
        'tool.batch-starting': () => {
          if (mode === 'early') loop.abort('abort before batch');
          return undefined;
        },
      },
    });
    const events = recordEvents(loop);
    try {
      const slowTurn = loop.runTurn(createUserMessage('run slow'));
      await slowStarted.promise;
      loop.abortTool('c_slow', 'stop slow');
      await slowTurn;
      const slow = toolEnded(events, 'c_slow');
      expect(slow.outcome.type).toBe('aborted');
      expect(slow.result).toStrictEqual({
        output: 'partial output',
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });

      mode = 'early';
      await expect(loop.runTurn(createUserMessage('run early'))).resolves.toMatchObject({ type: 'aborted' });
      const early = toolEnded(events, 'c_early');
      expect(early.taskId).toBeUndefined();
      expect(early.outcome.type).toBe('aborted');
      expect(early.result).toStrictEqual({
        output: [text('Tool "early" was aborted')],
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });

      mode = 'stuck';
      const stuckTurn = loop.runTurn(createUserMessage('run stuck'));
      await stuckStarted.promise;
      loop.abort('graceful');
      loop.abort('force');
      await expect(stuckTurn).resolves.toMatchObject({ type: 'aborted', reason: 'graceful' });
      const stuck = toolEnded(events, 'c_stuck');
      expect(stuck.outcome.type).toBe('aborted');
      expect(stuck.result).toStrictEqual({
        output: [text('Tool "stuck" was aborted')],
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
    } finally {
      never.resolve({ content: textToolContent('late') });
      await loop.close();
    }
  });

  it('marks unresolved tool calls as aborted errors during crash recovery', async () => {
    const loop = createLoop({
      requester: fullRequester(() => done('recovered')),
      executor: new ToolExecutor([]),
      input: {
        messages: [
          createUserMessage('before crash'),
          createAssistantMessage([], [call('c_crash', 'lost_tool')]),
        ],
        nextTurnId: 1,
        unfinished: { turnId: 0, trigger: 'normal', step: 1, stepUnfinished: true, appended: true },
      },
    });
    const events = recordEvents(loop);
    try {
      loop.resume();
      await loop.waitForIdle();
      const ended = toolEnded(events, 'c_crash');
      expect(ended.taskId).toBeUndefined();
      expect(ended.outcome).toMatchObject({ type: 'aborted', reason: CRASHED });
      expect(ended.result).toStrictEqual({
        output: [text('Tool "lost_tool" was aborted')],
        isError: true,
        note: undefined,
        durationMs: undefined,
        stopTurn: undefined,
        stopTurnReason: undefined,
      });
    } finally {
      await loop.close();
    }
  });
});
