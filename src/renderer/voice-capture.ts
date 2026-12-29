/**
 * Speaking instead of typing.
 *
 * A recording is kept until it has become text, because nobody can say the
 * same thing twice. If turning it into text fails it waits for Retry.
 */

export type VoiceState = 'idle' | 'starting' | 'recording' | 'transcribing' | 'failed';

export interface VoiceHost {
  transcribe(samples: number[]): Promise<string>;
  /** `stream` is what the microphone hears, while it is recording. */
  changed(state: VoiceState, stream?: MediaStream): void;
  heard(text: string): void;
  /** Nothing was recorded, or there were no words in it. */
  nothing(message: string): void;
}

export interface VoiceCapture {
  state(): VoiceState;
  start(): Promise<void>;
  /** Stop listening and turn what was said into text. */
  stop(): void;
  retry(): Promise<void>;
  discard(): void;
  /** Stop, and wait for the text. False if a recording is still not text. */
  finish(): Promise<boolean>;
}

const SAMPLE_RATE = 16_000;
/** Main accepts a little under nine minutes of sound at once. */
const LONGEST_MS = 8 * 60_000;

function microphoneProblem(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return "whim isn't allowed to use the microphone. Allow it in your system's privacy settings.";
  }
  if (name === 'NotFoundError') return 'No microphone found. Connect one and try again.';
  return "whim couldn't use the microphone. Close other apps that are using it, then try again.";
}

async function samplesOf(audio: Blob): Promise<number[]> {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE });
  try {
    const decoded = await context.decodeAudioData(await audio.arrayBuffer());
    return Array.from(decoded.getChannelData(0));
  } finally {
    void context.close();
  }
}

export function createVoiceCapture(host: VoiceHost): VoiceCapture {
  let state: VoiceState = 'idle';
  let recorder: MediaRecorder | null = null;
  let audio: Blob | null = null;
  let turned: Promise<void> = Promise.resolve();
  let attempt = 0;

  function enter(next: VoiceState, stream?: MediaStream): void {
    state = next;
    host.changed(next, stream);
  }

  async function turnIntoText(recording: Blob): Promise<void> {
    enter('transcribing');
    try {
      const text = (await host.transcribe(await samplesOf(recording))).trim();
      audio = null;
      enter('idle');
      if (text) host.heard(text);
      else host.nothing("whim didn't hear any words. Try again.");
    } catch (error) {
      console.error('[voice] transcription failed', error);
      enter('failed');
    }
  }

  function record(stream: MediaStream): void {
    const chunks: Blob[] = [];
    const active = new MediaRecorder(
      stream, MediaRecorder.isTypeSupported('audio/webm') ? { mimeType: 'audio/webm' } : undefined,
    );
    const limit = setTimeout(stop, LONGEST_MS);
    active.ondataavailable = ({ data }) => { if (data.size > 0) chunks.push(data); };
    turned = new Promise(resolve => {
      // Also fires by itself when the microphone is unplugged.
      active.onstop = () => {
        clearTimeout(limit);
        recorder = null;
        for (const track of stream.getTracks()) track.stop();
        if (chunks.length > 0) {
          audio = new Blob(chunks, { type: active.mimeType });
          void turnIntoText(audio).then(resolve);
        } else {
          enter('idle');
          host.nothing("whim didn't hear anything. Check your microphone and try again.");
          resolve();
        }
      };
    });
    active.start();
    recorder = active;
    enter('recording', stream);
  }

  async function start(): Promise<void> {
    if (state !== 'idle' && state !== 'failed') return;
    const mine = ++attempt;
    audio = null;
    enter('starting');
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (mine === attempt) {
        record(stream);
        return;
      }
    } catch (error) {
      console.error('[voice] microphone unavailable', error);
      if (mine === attempt) {
        enter('idle');
        host.nothing(microphoneProblem(error));
      }
    }
    for (const track of stream?.getTracks() ?? []) track.stop();
  }

  function stop(): void {
    if (state === 'starting') {
      attempt++;
      enter('idle');
    } else if (recorder?.state === 'recording') {
      recorder.stop();
    }
  }

  return {
    state: () => state,
    start,
    stop,
    async retry() {
      if (state !== 'failed' || !audio) return;
      turned = turnIntoText(audio);
      await turned;
    },
    discard() {
      if (state !== 'failed') return;
      audio = null;
      enter('idle');
    },
    async finish() {
      stop();
      await turned;
      return audio === null;
    },
  };
}

/** Draw what the microphone hears as moving bars. Returns how to stop. */
export function drawSound(canvas: HTMLCanvasElement, stream: MediaStream, width: number, height: number): () => void {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 256;
  analyser.smoothingTimeConstant = 0.7;
  context.createMediaStreamSource(stream).connect(analyser);

  const scale = window.devicePixelRatio || 1;
  canvas.width = width * scale;
  canvas.height = height * scale;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);

  const levels = new Uint8Array(analyser.frequencyBinCount);
  const bars = 40;
  const gap = 2;
  const barWidth = (width * 0.7 - gap * (bars - 1)) / bars;
  const left = width * 0.15;
  const color = document.body.classList.contains('dark') ? '248, 113, 113' : '239, 68, 68';

  let frame = requestAnimationFrame(function draw() {
    analyser.getByteFrequencyData(levels);
    ctx.clearRect(0, 0, width, height);
    for (let bar = 0; bar < bars; bar++) {
      // Speech sits in the lower part of the range; the lowest bins are hum.
      const bin = Math.floor((bar + 2) * (levels.length * 0.6) / bars);
      const level = levels[Math.min(bin, levels.length - 1)] / 255;
      const barHeight = Math.max(3, level * height * 0.75);
      ctx.fillStyle = `rgba(${color}, ${0.4 + level * 0.6})`;
      ctx.beginPath();
      ctx.roundRect(left + bar * (barWidth + gap), (height - barHeight) / 2, barWidth, barHeight, barWidth / 2);
      ctx.fill();
    }
    frame = requestAnimationFrame(draw);
  });

  return () => {
    cancelAnimationFrame(frame);
    void context.close();
  };
}
