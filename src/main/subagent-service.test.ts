import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SubagentTracker } from './subagent-service';

const PARENT = 'parent';
let tracker: SubagentTracker;
let changed: string[];

beforeEach(() => {
  vi.useFakeTimers();
  tracker = new SubagentTracker();
  changed = [];
  tracker.onChange(parent => changed.push(parent));
});
afterEach(() => { vi.useRealTimers(); });

const start = (agentId = 'a', parent = PARENT) => tracker.trackStarted(parent, {
  agentId, toolCallId: `call-${agentId}`, agentName: 'explore', agentDisplayName: 'Explore', agentDescription: 'Looks around',
});
const agent = (id = 'a', parent = PARENT) => tracker.getSubagent(parent, id)!;
const texts = () => agent().turns.map(({ response, inboundMessage }) => response || `> ${inboundMessage?.content}`);

describe('SubagentTracker', () => {
  it('follows a sub-agent from its task to its result, and through what it is asked afterwards', async () => {
    await start();
    tracker.trackInbound(PARENT, 'a', 'Find foo');
    tracker.trackIntent(PARENT, 'a', 'Reading code');
    tracker.trackStreamingDelta(PARENT, 'a', 'Let me ');
    tracker.trackStreamingDelta(PARENT, 'a', 'look');
    expect(agent()).toMatchObject({ status: 'running', streamingContent: 'Let me look', progress: { currentIntent: 'Reading code' } });

    await tracker.trackMessage(PARENT, 'a', 'Let me look', false);
    await tracker.trackToolStart(PARENT, 'a', { toolCallId: '1', toolName: 'grep', args: { pattern: 'foo' } });
    await tracker.trackToolStart(PARENT, 'a', { toolCallId: '2', toolName: 'view', args: {} });
    await tracker.trackToolComplete(PARENT, 'a', { toolCallId: '1', success: true, result: '3 matches' });
    await tracker.trackToolComplete(PARENT, 'a', { toolCallId: '2', success: false, error: 'No such file' });
    tracker.trackUsage(PARENT, 'a', 500, 200, 'fast-model');
    tracker.trackUsage(PARENT, 'a', 100, 50);
    await tracker.trackMessage(PARENT, 'a', 'Found it', true);
    // The end of its task is announced by itself, with the totals.
    expect(agent().status).toBe('running');
    await tracker.trackFinished(PARENT, { agentId: 'a', status: 'completed', durationMs: 1200, totalTokens: 900, totalToolCalls: 2 });

    expect(texts()).toEqual(['> Find foo', 'Let me look', 'Found it']);
    expect(agent()).toMatchObject({
      status: 'completed', streamingContent: '', durationMs: 1200, totalTokens: 900, totalToolCalls: 2, model: 'fast-model',
      progress: { totalInputTokens: 600, totalOutputTokens: 250, toolCallsCompleted: 2, resolvedModel: 'fast-model' },
      toolCalls: [{ completed: true, success: true, result: '3 matches' }, { completed: true, success: false, error: 'No such file' }],
    });

    tracker.trackInbound(PARENT, 'a', 'And bar?');
    expect(agent().status).toBe('running');
    await tracker.trackMessage(PARENT, 'a', 'Checking', false);
    expect(agent().status).toBe('running');
    await tracker.trackMessage(PARENT, 'a', 'No bar', true);
    expect(agent().status).toBe('idle');
    expect(texts().slice(3)).toEqual(['> And bar?', 'Checking', 'No bar']);
  });

  it.each([
    [{ status: 'failed', error: 'It broke' }],
    [{ status: 'cancelled' }],
  ] as const)('keeps what a sub-agent was in the middle of when it ended (%o)', async end => {
    await start();
    await tracker.trackToolStart(PARENT, 'a', { toolCallId: '1', toolName: 'bash', args: {} });
    tracker.trackStreamingDelta(PARENT, 'a', 'So far');
    vi.advanceTimersByTime(3000);
    await tracker.trackFinished(PARENT, { agentId: 'a', ...end });
    expect(texts()).toEqual(['So far']);
    expect(agent()).toMatchObject({ ...end, durationMs: 3000, toolCalls: [{ completed: true }] });
    expect(agent().toolCalls[0].success).toBeUndefined();
  });

  it('keeps only the latest of a long run', async () => {
    await start();
    for (let i = 0; i <= 50; i++) await tracker.trackMessage(PARENT, 'a', `turn ${i}`, false);
    expect(agent().turns.map(({ turnIndex }) => turnIndex)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    for (let i = 0; i <= 200; i++) await tracker.trackToolStart(PARENT, 'a', { toolCallId: `${i}`, toolName: 'grep', args: {} });
    expect(agent().toolCalls).toHaveLength(200);
    expect(agent().toolCalls[0].toolCallId).toBe('1');
  });

  it('announces changes at most twice a second for each sub-agent', async () => {
    await start('a');
    tracker.trackIntent(PARENT, 'a', 'Reading');
    await start('b', 'other');
    expect(changed).toEqual([]);
    vi.advanceTimersByTime(500);
    expect(changed).toEqual([PARENT, 'other']);
    tracker.trackIntent(PARENT, 'a', 'Writing');
    vi.advanceTimersByTime(500);
    expect(changed).toEqual([PARENT, 'other', PARENT]);
  });

  it('forgets the sub-agents of an agent that is gone', async () => {
    await start('a');
    await start('b', 'other');
    tracker.clearParent(PARENT);
    // Late events of a session that was closed are of no use.
    await tracker.trackMessage(PARENT, 'a', 'Late', true);
    vi.advanceTimersByTime(500);
    expect(agent('a')).toBeUndefined();
    expect(agent('b', 'other').status).toBe('running');
    expect(changed).toEqual(['other']);
  });
});
