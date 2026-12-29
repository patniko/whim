import React, { forwardRef, useState, useRef, useCallback, useEffect, useImperativeHandle } from 'react';

export interface VoiceRecorderHandle {
  /**
   * End a recording and wait until its clip is in the document. Resolves to
   * false when a clip is left that couldn't be added.
   */
  finish(): Promise<boolean>;
}

interface VoiceRecorderButtonProps {
  theme: 'light' | 'dark';
  onStart: () => void;
  /** Put the clip in the document. Rejects when its audio could not be saved. */
  onClip: (clip: Blob) => Promise<void>;
  /** There won't be a clip after all. */
  onCancel: () => void;
  onProblem: (message: string) => void;
}

type RecorderState = 'idle' | 'starting' | 'recording' | 'adding' | 'failed';

const MAX_RECORDING_MS = 5 * 60 * 1000; // 5 minutes

export const VoiceRecorderButton = forwardRef<VoiceRecorderHandle, VoiceRecorderButtonProps>(function VoiceRecorderButton({
  theme,
  onStart,
  onClip,
  onCancel,
  onProblem,
}, ref) {
  const [state, setState] = useState<RecorderState>('idle');
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const analyserCtxRef = useRef<AudioContext | null>(null);
  const animFrameRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const micRef = useRef<HTMLButtonElement>(null);
  const stopRef = useRef<HTMLButtonElement>(null);
  const maxTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  /** A clip that isn't in the document yet. */
  const clipRef = useRef<Blob | null>(null);
  const workRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cleanupAudio();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const cleanupAudio = useCallback(() => {
    if (animFrameRef.current !== null) {
      cancelAnimationFrame(animFrameRef.current);
      animFrameRef.current = null;
    }
    if (analyserCtxRef.current) {
      analyserCtxRef.current.close().catch(() => {});
      analyserCtxRef.current = null;
    }
    streamRef.current?.getTracks().forEach(t => t.stop());
    streamRef.current = null;
    if (maxTimerRef.current) {
      clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
  }, []);

  // Start waveform animation once recording state is set AND canvas is in DOM.
  // This mirrors the main app approach: canvas is always rendered, waveform
  // starts via effect after the stream is available.
  useEffect(() => {
    if (state !== 'recording') return;
    const stream = streamRef.current;
    const canvas = canvasRef.current;
    if (!stream || !canvas) return;

    const actx = new AudioContext();
    analyserCtxRef.current = actx;
    const source = actx.createMediaStreamSource(stream);
    const analyser = actx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.7;
    source.connect(analyser);

    const dpr = window.devicePixelRatio || 1;
    const rect = canvas.getBoundingClientRect();
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;

    const ctx = canvas.getContext('2d')!;
    ctx.scale(dpr, dpr);
    const w = rect.width;
    const h = rect.height;
    const bufLen = analyser.frequencyBinCount;
    const dataArray = new Uint8Array(bufLen);

    // Same params as main UI: 40 bars, 0.7 total width, minBar 3, h*0.75
    const barCount = 40;
    const barGap = 2;
    const totalBarWidth = w * 0.7;
    const barWidth = (totalBarWidth - barGap * (barCount - 1)) / barCount;
    const startX = (w - totalBarWidth) / 2;
    const dangerColor =
      getComputedStyle(document.body).getPropertyValue('--color-danger').trim()
      || getComputedStyle(document.documentElement).getPropertyValue('--color-danger').trim()
      || 'red';

    function draw(): void {
      analyser.getByteFrequencyData(dataArray);
      ctx.clearRect(0, 0, w, h);

      for (let i = 0; i < barCount; i++) {
        const binIndex = Math.floor((i + 2) * (bufLen * 0.6) / barCount);
        const val = dataArray[Math.min(binIndex, bufLen - 1)] / 255;
        const minBar = 3;
        const barH = Math.max(minBar, val * (h * 0.75));
        const x = startX + i * (barWidth + barGap);
        const y = (h - barH) / 2;

        const alpha = 0.4 + val * 0.6;
        ctx.fillStyle = dangerColor;
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        ctx.roundRect(x, y, barWidth, barH, barWidth / 2);
        ctx.fill();
        ctx.globalAlpha = 1;
      }

      animFrameRef.current = requestAnimationFrame(draw);
    }

    animFrameRef.current = requestAnimationFrame(draw);

    return () => {
      if (animFrameRef.current !== null) {
        cancelAnimationFrame(animFrameRef.current);
        animFrameRef.current = null;
      }
      actx.close().catch(() => {});
      analyserCtxRef.current = null;
    };
  }, [state, theme]);

  const addClip = async () => {
    setState('adding');
    try {
      await onClip(clipRef.current!);
      clipRef.current = null;
      if (mountedRef.current) setState('idle');
    } catch (error) {
      if (!mountedRef.current) return;
      setState('failed');
      onProblem(error instanceof Error ? error.message : 'Couldn’t add the recording.');
    }
  };

  const startRecording = async () => {
    setState('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;
      if (!mountedRef.current) {
        cleanupAudio();
        return;
      }
      const recorder = new MediaRecorder(stream, { mimeType: 'audio/webm' });
      const chunks: Blob[] = [];
      mediaRecorderRef.current = recorder;
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      recorder.onstop = () => {
        cleanupAudio();
        if (!mountedRef.current) return;
        if (!chunks.length) {
          setState('idle');
          onCancel();
          onProblem('Nothing was recorded. Check your microphone.');
          return;
        }
        clipRef.current = new Blob(chunks, { type: 'audio/webm' });
        workRef.current = addClip();
      };
      recorder.start();
      // Setting state to 'recording' triggers the useEffect that starts waveform
      setState('recording');
      onStart();
      maxTimerRef.current = setTimeout(() => {
        onProblem('Recordings stop after 5 minutes.');
        stopRecording();
      }, MAX_RECORDING_MS);
    } catch (error) {
      cleanupAudio();
      if (!mountedRef.current) return;
      console.error('[canvas] Could not record:', error);
      setState('idle');
      onProblem(error instanceof DOMException && error.name === 'NotAllowedError'
        ? 'whim can’t use the microphone. Allow it in your system settings.'
        : 'Couldn’t start recording. Check your microphone.');
    }
  };

  const stopRecording = () => {
    if (mediaRecorderRef.current?.state === 'recording') mediaRecorderRef.current.stop();
  };

  const discardClip = () => {
    clipRef.current = null;
    setState('idle');
    onCancel();
  };

  useImperativeHandle(ref, () => ({
    async finish() {
      const recorder = mediaRecorderRef.current;
      if (recorder?.state === 'recording') {
        const stopped = new Promise(resolve => recorder.addEventListener('stop', resolve, { once: true }));
        recorder.stop();
        await stopped;
      }
      await workRef.current;
      if (clipRef.current) await (workRef.current = addClip());
      return clipRef.current === null;
    },
  }));

  // One button takes the place of the other, so the focus moves along.
  const usedRef = useRef(false);
  useEffect(() => {
    if (usedRef.current && document.activeElement === document.body) (state === 'recording' ? stopRef : micRef).current?.focus();
  }, [state]);

  const isRecording = state === 'recording';
  return (
    <>
      <button
        ref={stopRef}
        type="button"
        className={`canvas-voice-waveform-bar ${isRecording ? '' : 'hidden'}`}
        aria-label="Stop recording"
        onClick={stopRecording}
      >
        <canvas ref={canvasRef} className="canvas-voice-waveform" />
        <span className="canvas-voice-waveform-label">click to stop</span>
      </button>
      <div className={`canvas-voice-recorder ${isRecording ? 'hidden' : ''}`}>
        {state === 'failed' ? (
          <div className="canvas-voice-failed" role="alert">
            <span>This recording isn’t saved yet.</span>
            <button type="button" onClick={() => { workRef.current = addClip(); }}>Try again</button>
            <button type="button" onClick={discardClip}>Discard</button>
          </div>
        ) : (
          <button
            ref={micRef}
            type="button"
            className="canvas-mic-btn"
            onClick={() => { usedRef.current = true; void startRecording(); }}
            disabled={state !== 'idle'}
            title="Record voice clip"
            aria-label="Record voice clip"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
              <path d="M8 1a2.5 2.5 0 0 0-2.5 2.5v4a2.5 2.5 0 0 0 5 0v-4A2.5 2.5 0 0 0 8 1zM4 6.5a.5.5 0 0 1 1 0v1a3 3 0 0 0 6 0v-1a.5.5 0 0 1 1 0v1a4 4 0 0 1-3.5 3.97V13H10a.5.5 0 0 1 0 1H6a.5.5 0 0 1 0-1h1.5v-1.53A4 4 0 0 1 4 7.5v-1z" />
            </svg>
          </button>
        )}
      </div>
    </>
  );
});

/** Decode a clip into the 16 kHz mono samples that transcription takes. */
export async function toSamples(clip: Blob): Promise<number[]> {
  const audio = new AudioContext({ sampleRate: 16000 });
  try {
    const decoded = await audio.decodeAudioData(await clip.arrayBuffer());
    return Array.from(decoded.getChannelData(0));
  } finally {
    void audio.close();
  }
}
