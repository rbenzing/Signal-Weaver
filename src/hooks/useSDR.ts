/**
 * useSDR — central SDR orchestrator hook.
 * Owns the ISDRDevice, IDSPPipeline, and IAudioOutput instances directly and
 * manages connection state, the streaming loop, and spectrum/signal snapshots.
 * Accepts injected `_device`/`_audio`/`_pipeline` fakes for hardware-free testing.
 */

import { useState, useCallback, useRef, useEffect } from 'react';
import type { ISDRDevice, IAudioOutput, IDSPPipeline, DemodMode } from '@/lib/interfaces';
import { HackRFDevice } from '@/lib/hackrf-usb';
import { DSPPipeline } from '@/lib/dsp-pipeline';
import { AudioOutput } from '@/lib/audio-output';

const DEFAULT_FREQUENCY = 100e6;
const DEFAULT_SAMPLE_RATE = 8e6;
const DEFAULT_BASEBAND_FILTER = 1.75e6;
const DEFAULT_LNA_GAIN = 16;
const DEFAULT_VGA_GAIN = 16;
const DEFAULT_AMP_ENABLED = false;
const DEFAULT_MODE: DemodMode = 'FM';
const PEAK_DECAY = 0.995;

export interface UseSDROptions {
  mode?: DemodMode;
  frequency?: number;
  sampleRate?: number;
  bandwidth?: number;
  lnaGain?: number;
  vgaGain?: number;
  ampEnabled?: boolean;
  volume?: number;
  isMuted?: boolean;
  audioOutputDevice?: string;
  /** Injected device for testing */
  _device?: ISDRDevice;
  /** Injected audio output for testing */
  _audio?: IAudioOutput;
  /** Injected DSP pipeline for testing */
  _pipeline?: IDSPPipeline;
}

interface SDRState {
  isConnected: boolean;
  isActive: boolean;
  serialNumber: string | undefined;
  firmwareVersion: string | undefined;
  signalStrength: number;
  peakHold: number;
  noiseFloor: number;
  tunedFrequency: number;
  centerFrequency: number;
  lnaGain: number;
  vgaGain: number;
  connectionType: 'webusb' | null;
  spectrumData: number[];
}

export function useSDR(options: UseSDROptions = {}) {
  const {
    mode = DEFAULT_MODE,
    frequency = DEFAULT_FREQUENCY,
    sampleRate = DEFAULT_SAMPLE_RATE,
    bandwidth = DEFAULT_BASEBAND_FILTER,
    lnaGain: initLnaGain = DEFAULT_LNA_GAIN,
    vgaGain: initVgaGain = DEFAULT_VGA_GAIN,
    ampEnabled = DEFAULT_AMP_ENABLED,
    volume = 75,
    isMuted = false,
    audioOutputDevice = 'default',
    _device,
    _audio,
    _pipeline,
  } = options;

  // Use injected or create real instances — constructed once (lazily), not on
  // every render. `useRef(new HackRFDevice())` would evaluate its argument each
  // render and throw the result away; while streaming the hook re-renders
  // ~20×/sec, so that would be ~1.6 MB/s of DSPPipeline garbage. The `null!`
  // seed keeps the ref typed non-null while deferring construction to first use.
  const deviceRef = useRef<ISDRDevice>(null!);
  const audioRef = useRef<IAudioOutput>(null!);
  const pipelineRef = useRef<IDSPPipeline>(null!);
  // Injected instances (tests) or real ones are bound once, on first render.
  if (!deviceRef.current) deviceRef.current = _device ?? new HackRFDevice();
  if (!audioRef.current) audioRef.current = _audio ?? new AudioOutput();
  if (!pipelineRef.current) pipelineRef.current = _pipeline ?? new DSPPipeline(mode, sampleRate, 0);

  const modeRef = useRef(mode);
  const sampleRateRef = useRef(sampleRate);
  const bandwidthRef = useRef(bandwidth);
  const ampEnabledRef = useRef(ampEnabled);
  const volumeRef = useRef(volume);
  const mutedRef = useRef(isMuted);
  const audioDeviceRef = useRef(audioOutputDevice);

  // Sync option refs when props change
  useEffect(() => {
    modeRef.current = mode;
    pipelineRef.current.setMode(mode);
  }, [mode]);
  useEffect(() => {
    volumeRef.current = volume;
    audioRef.current.setVolume(volume);
  }, [volume]);
  useEffect(() => {
    mutedRef.current = isMuted;
    audioRef.current.setMuted(isMuted);
  }, [isMuted]);
  useEffect(() => {
    audioDeviceRef.current = audioOutputDevice;
    audioRef.current.setOutputDevice(audioOutputDevice);
  }, [audioOutputDevice]);

  const [state, setState] = useState<SDRState>({
    isConnected: false,
    isActive: false,
    serialNumber: undefined,
    firmwareVersion: undefined,
    signalStrength: -100,
    peakHold: -100,
    noiseFloor: -100,
    tunedFrequency: frequency,
    centerFrequency: frequency,
    lnaGain: initLnaGain,
    vgaGain: initVgaGain,
    connectionType: null,
    spectrumData: [],
  });

  const tunedFrequencyRef = useRef(frequency);
  const centerFrequencyRef = useRef(frequency);
  const peakHoldRef = useRef(-100);
  const lnaGainRef = useRef(initLnaGain);
  const vgaGainRef = useRef(initVgaGain);
  // Guards against overlapping startStreaming() calls (double-click, HMR) that
  // would otherwise spawn two USB read loops on the same endpoint.
  const streamingRef = useRef(false);

  // Throttle spectrum/signal-meter setState to ~20 fps to avoid flooding React
  // with ~976 re-renders/sec (one per USB transfer at 8 MS/s).
  const lastStateUpdateRef = useRef(0);

  // ==================== CONNECT ====================
  const connect = useCallback(async (): Promise<boolean> => {
    if (typeof navigator === 'undefined' || !('usb' in navigator)) {
      console.warn('useSDR: WebUSB not available. Please use Chrome or Edge.');
      return false;
    }
    try {
      const info = await deviceRef.current.connect();
      setState(prev => ({
        ...prev,
        isConnected: true,
        connectionType: 'webusb',
        serialNumber: info.serialNumber,
        firmwareVersion: info.firmwareVersion,
      }));
      return true;
    } catch (err) {
      console.error('useSDR: connect failed', err);
      return false;
    }
  }, []);

  // ==================== DISCONNECT ====================
  const disconnect = useCallback(async (): Promise<void> => {
    streamingRef.current = false;
    audioRef.current.stop();
    await deviceRef.current.disconnect();
    peakHoldRef.current = -100;
    setState(prev => ({
      ...prev,
      isConnected: false,
      isActive: false,
      connectionType: null,
      signalStrength: -100,
      peakHold: -100,
    }));
  }, []);

  // ==================== UNEXPECTED STREAM END ====================
  // Called when the device layer reports the RX stream died on its own
  // (transfer error, a thrown DSP callback, or a physical unplug) — as opposed
  // to an intentional stopStreaming(). Reflects the dead stream in the UI so it
  // doesn't keep showing an active session with no audio.
  const handleStreamEnded = useCallback((error?: Error): void => {
    if (error) console.error('useSDR: RX stream ended unexpectedly', error);
    streamingRef.current = false;
    audioRef.current.stop();
    setState(prev => ({
      ...prev,
      isActive: false,
      isConnected: deviceRef.current.isConnected,
      connectionType: deviceRef.current.isConnected ? prev.connectionType : null,
      signalStrength: -100,
    }));
  }, []);

  // ==================== DATA CALLBACK ====================
  const onIQData = useCallback((data: Int8Array): void => {
    const result = pipelineRef.current.process(data);

    // Peak hold with decay (additive dB decay: ~-0.0435 dB/step toward more negative)
    const newPeak = Math.max(result.peak, peakHoldRef.current + 20 * Math.log10(PEAK_DECAY));
    peakHoldRef.current = newPeak;

    // Route audio — skip zero-length warm-up frames
    if (result.audioSamples.length > 0) {
      audioRef.current.play(result.audioSamples, result.audioSampleRate, modeRef.current);
    }

    // Throttle React state updates to ~20 fps (50ms).
    // Without this, setState fires ~976×/sec (once per USB transfer at 8 MS/s),
    // which floods React's reconciler and blocks the main thread — starving the
    // Web Audio scheduler and causing dropouts or complete silence.
    const nowMs = performance.now();
    if (nowMs - lastStateUpdateRef.current >= 50) {
      lastStateUpdateRef.current = nowMs;
      setState(prev => ({
        ...prev,
        signalStrength: result.signalStrength,
        peakHold: newPeak,
        noiseFloor: result.noiseFloor,
        spectrumData: Array.from(result.spectrumData),
      }));
    }
  }, []);

  // ==================== START STREAMING ====================
  const startStreaming = useCallback(async (): Promise<void> => {
    // In-flight guard: ignore a second start until the first has stopped.
    if (streamingRef.current) return;
    streamingRef.current = true;
    try {
      // Init audio
      await audioRef.current.init();
      audioRef.current.setVolume(volumeRef.current);
      audioRef.current.setMuted(mutedRef.current);

      // Reset pipeline
      pipelineRef.current.reset();
      peakHoldRef.current = -100;

      // Configure hardware — use ref to avoid stale closure on tunedFrequency
      const dev = deviceRef.current;
      await dev.setSampleRate(sampleRateRef.current);
      await dev.setBasebandFilter(bandwidthRef.current);
      await dev.setFrequency(tunedFrequencyRef.current);
      await dev.setAmpEnable(ampEnabledRef.current);
      await dev.setLnaGain(lnaGainRef.current);
      await dev.setVgaGain(vgaGainRef.current);

      console.log(
        `useSDR: startStreaming → freq=${(tunedFrequencyRef.current / 1e6).toFixed(3)} MHz, ` +
        `SR=${(sampleRateRef.current / 1e6).toFixed(1)} MS/s, ` +
        `LNA=${lnaGainRef.current} dB, VGA=${vgaGainRef.current} dB`
      );

      // Start RX — handleStreamEnded fires if the stream dies unexpectedly.
      await dev.startRx(onIQData, handleStreamEnded);

      setState(prev => ({ ...prev, isActive: true, peakHold: -100 }));
    } catch (err) {
      console.error('useSDR: startStreaming failed', err);
      streamingRef.current = false;
      setState(prev => ({ ...prev, isActive: false }));
    }
  }, [onIQData, handleStreamEnded]);

  // ==================== STOP STREAMING ====================
  const stopStreaming = useCallback(async (): Promise<void> => {
    streamingRef.current = false;
    audioRef.current.stop();
    await deviceRef.current.stopStreaming();
    setState(prev => ({
      ...prev,
      isActive: false,
      signalStrength: -100,
    }));
  }, []);

  // ==================== SETTERS ====================
  // NOTE: useSDR does not (yet) implement digital frequency-translation tuning,
  // so there is no independent hardware-center vs. DSP-offset split — every tune
  // is a hardware retune. Center and tuned therefore track the SAME frequency;
  // both refs and both state fields are updated together so the displays and the
  // value used at the next startStreaming() can never silently disagree.
  // (Restoring true center/offset tuning is a separate, hardware-verified task.)
  const setFrequency = useCallback(async (freq: number): Promise<void> => {
    tunedFrequencyRef.current = freq;
    centerFrequencyRef.current = freq;
    setState(prev => ({ ...prev, tunedFrequency: freq, centerFrequency: freq }));
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setFrequency(freq);
    }
  }, []);

  const setCenterFrequency = useCallback(async (freq: number): Promise<void> => {
    tunedFrequencyRef.current = freq;
    centerFrequencyRef.current = freq;
    setState(prev => ({ ...prev, tunedFrequency: freq, centerFrequency: freq }));
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setFrequency(freq);
    }
  }, []);

  const setLnaGain = useCallback(async (gain: number): Promise<void> => {
    lnaGainRef.current = gain;
    setState(prev => ({ ...prev, lnaGain: gain }));
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setLnaGain(gain);
    }
  }, []);

  const setVgaGain = useCallback(async (gain: number): Promise<void> => {
    vgaGainRef.current = gain;
    setState(prev => ({ ...prev, vgaGain: gain }));
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setVgaGain(gain);
    }
  }, []);

  const setAmpEnable = useCallback(async (enabled: boolean): Promise<void> => {
    ampEnabledRef.current = enabled;
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setAmpEnable(enabled);
    }
  }, []);

  const setSampleRate = useCallback(async (rate: number): Promise<void> => {
    sampleRateRef.current = rate;
    pipelineRef.current.setSampleRate(rate);
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setSampleRate(rate);
    }
  }, []);

  const setBasebandFilter = useCallback(async (bw: number): Promise<void> => {
    bandwidthRef.current = bw;
    if (deviceRef.current.isConnected) {
      await deviceRef.current.setBasebandFilter(bw);
    }
  }, []);

  const setMode = useCallback((newMode: DemodMode): void => {
    modeRef.current = newMode;
    pipelineRef.current.setMode(newMode);
  }, []);

  // setTxMode is a no-op in the new architecture (TX not yet implemented)
  // kept for API compatibility with TransceiverControl
  const setTxMode = useCallback(async (_enabled: boolean): Promise<void> => {
    // TX mode not implemented in the refactored pipeline
  }, []);

  // ==================== PROP-DRIVEN SYNC ====================
  // Keep the refs, pipeline, and (when connected) hardware in step with the
  // controlled props, so a consumer that updates only a prop — the idiomatic
  // React way — is honored without also having to call the imperative setter.
  // The setters no-op the hardware call while disconnected, so mount-time runs
  // are cheap. (mode/volume/isMuted/audioOutputDevice are synced above.)
  useEffect(() => { void setFrequency(frequency); }, [frequency, setFrequency]);
  useEffect(() => { void setSampleRate(sampleRate); }, [sampleRate, setSampleRate]);
  useEffect(() => { void setBasebandFilter(bandwidth); }, [bandwidth, setBasebandFilter]);
  useEffect(() => { void setLnaGain(initLnaGain); }, [initLnaGain, setLnaGain]);
  useEffect(() => { void setVgaGain(initVgaGain); }, [initVgaGain, setVgaGain]);
  useEffect(() => { void setAmpEnable(ampEnabled); }, [ampEnabled, setAmpEnable]);

  // ==================== TEARDOWN + PHYSICAL DISCONNECT ====================
  // Without this, unmounting while active leaves the USB read loop and the
  // AudioContext running forever, and onIQData keeps calling setState on an
  // unmounted hook. Also reflect a physical unplug — surfaced by the WebUSB
  // stack as a 'disconnect' event — in the connection state.
  useEffect(() => {
    const device = deviceRef.current;
    const audio = audioRef.current;

    const teardown = () => {
      streamingRef.current = false;
      audio.stop();
      device.disconnect().catch(() => {});
    };

    const handleUsbDisconnect = () => {
      // On physical removal, device.isConnected (backed by USBDevice.opened)
      // flips to false; if our state still says connected, it was our device.
      if (!device.isConnected) {
        streamingRef.current = false;
        audio.stop();
        setState(prev =>
          prev.isConnected
            ? {
                ...prev,
                isConnected: false,
                isActive: false,
                connectionType: null,
                signalStrength: -100,
                peakHold: -100,
              }
            : prev,
        );
      }
    };

    const usb = (navigator as Navigator & {
      usb?: {
        addEventListener?: (t: string, l: EventListener) => void;
        removeEventListener?: (t: string, l: EventListener) => void;
      };
    }).usb;
    // Guard the method, not just the object — jsdom stubs navigator.usb as {}.
    const hasUsbEvents = typeof usb?.addEventListener === 'function';
    if (hasUsbEvents) usb!.addEventListener!('disconnect', handleUsbDisconnect);
    window.addEventListener('beforeunload', teardown);

    return () => {
      if (hasUsbEvents) usb!.removeEventListener?.('disconnect', handleUsbDisconnect);
      window.removeEventListener('beforeunload', teardown);
      teardown();
    };
  }, []);

  return {
    ...state,
    connect,
    disconnect,
    startStreaming,
    stopStreaming,
    setFrequency,
    setCenterFrequency,
    setLnaGain,
    setVgaGain,
    setAmpEnable,
    setSampleRate,
    setBasebandFilter,
    setMode,
    setTxMode,
  };
}
