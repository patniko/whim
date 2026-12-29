import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ client: null as unknown, model: null as string | null }));
vi.mock('./ai', () => ({ getCopilotClient: () => state.client }));
vi.mock('./config', () => ({ getConfigValue: () => state.model }));

import { defaultModel } from './default-model';

function connect(...offered: string[]) {
  const list = vi.fn().mockResolvedValue({ models: offered.map(id => ({ id })) });
  state.client = { rpc: { models: { list } } };
  return list;
}

beforeEach(() => { state.model = 'gpt-5'; });

it('asks whether the chosen model is on offer once per connection', async () => {
  const list = connect('gpt-5');
  expect(await defaultModel()).toBe('gpt-5');
  expect(await defaultModel()).toBe('gpt-5');
  expect(list).toHaveBeenCalledTimes(1);

  // Another account may not have it.
  connect('claude');
  expect(await defaultModel()).toBeUndefined();
});

it('keeps the chosen model when the list can’t be read', async () => {
  connect().mockRejectedValue(new Error('offline'));
  expect(await defaultModel()).toBe('gpt-5');
  connect();
  expect(await defaultModel()).toBe('gpt-5');
});
