import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createVoiceCapture, type VoiceCapture, type VoiceState } from './voice-capture';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

class FakeRecorder {
  static isTypeSupported = () => true;
  static current: FakeRecorder;
  static sound = 'spoken words';
  state = 'inactive';
  mimeType = 'audio/webm';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() { FakeRecorder.current = this; }
  start(): void { this.state = 'recording'; }
  stop(): void {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob([FakeRecorder.sound]) });
    this.onstop?.();
  }
}

let microphone: { stop: ReturnType<typeof vi.fn> };
let getUserMedia: ReturnType<typeof vi.fn>;
let transcribe: Mock<(samples: number[]) => Promise<string>>;
let states: VoiceState[];
let heard: string[];
let nothing: string[];
let voice: VoiceCapture;

beforeEach(() => {
  microphone = { stop: vi.fn() };
  getUserMedia = vi.fn(async () => ({ getTracks: () => [microphone] }));
  transcribe = vi.fn(async () => ' Call Sam tomorrow ');
  FakeRecorder.sound = 'spoken words';
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal('MediaRecorder', FakeRecorder);
  vi.stubGlobal('AudioContext', class {
    decodeAudioData = async () => ({ getChannelData: () => new Float32Array([0.5, 0.25]) });
    close = async () => {};
  });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  states = [];
  heard = [];
  nothing = [];
  voice = createVoiceCapture({
    transcribe, changed: state => states.push(state), heard: text => heard.push(text), nothing: message => nothing.push(message),
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('voice capture', () => {
  it('turns what was said into text and lets go of the microphone', async () => {
    await voice.start();
    voice.stop();
    expect(await voice.finish()).toBe(true);
    expect(states).toEqual(['starting', 'recording', 'transcribing', 'idle']);
    expect(transcribe).toHaveBeenCalledWith([0.5, 0.25]);
    expect(heard).toEqual(['Call Sam tomorrow']);
    expect(microphone.stop).toHaveBeenCalled();
  });

  it('keeps a recording it could not turn into text, and tries the same one again', async () => {
    transcribe.mockRejectedValueOnce(new Error('Voice worker exited (1)'));
    await voice.start();
    expect(await voice.finish()).toBe(false);
    expect(voice.state()).toBe('failed');

    await voice.retry();
    expect(transcribe).toHaveBeenCalledTimes(2);
    expect(transcribe.mock.calls[1]).toEqual(transcribe.mock.calls[0]);
    expect(heard).toEqual(['Call Sam tomorrow']);
    expect(await voice.finish()).toBe(true);
  });

  it('forgets a failed recording only when told to', async () => {
    transcribe.mockRejectedValue(new Error('busy'));
    await voice.start();
    await voice.finish();
    voice.discard();
    expect(voice.state()).toBe('idle');
    expect(await voice.finish()).toBe(true);
    expect(heard).toEqual([]);
  });

  it('never starts recording if it was stopped while asking for the microphone', async () => {
    let allow!: (stream: unknown) => void;
    getUserMedia.mockReturnValue(new Promise(resolve => { allow = resolve; }));
    const started = voice.start();
    voice.stop();
    expect(voice.state()).toBe('idle');
    allow({ getTracks: () => [microphone] });
    await started;
    expect(voice.state()).toBe('idle');
    expect(microphone.stop).toHaveBeenCalled();
    expect(states).not.toContain('recording');
  });

  it('keeps what was said when the microphone goes away', async () => {
    await voice.start();
    FakeRecorder.current.stop();
    await settle();
    expect(heard).toEqual(['Call Sam tomorrow']);
  });

  it('stops by itself before a recording is too long to turn into text', async () => {
    vi.useFakeTimers();
    try {
      await voice.start();
      await vi.advanceTimersByTimeAsync(8 * 60_000);
      expect(heard).toEqual(['Call Sam tomorrow']);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['access is denied', Object.assign(new Error('denied'), { name: 'NotAllowedError' }), 'privacy settings'],
    ['there is no microphone', Object.assign(new Error('none'), { name: 'NotFoundError' }), 'No microphone found'],
  ])('says what to do when %s', async (_case, error, message) => {
    getUserMedia.mockRejectedValue(error);
    await voice.start();
    expect(voice.state()).toBe('idle');
    expect(nothing).toEqual([expect.stringContaining(message)]);
  });

  it('says so when there were no words', async () => {
    transcribe.mockResolvedValue('  ');
    await voice.start();
    await voice.finish();
    expect(heard).toEqual([]);
    expect(nothing).toEqual(["whim didn't hear any words. Try again."]);
  });
});
