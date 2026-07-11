/**
 * DSPPipeline — pure class wrapping all DSP state, extracted from useHackRF.
 * No React, no browser APIs.
 */

import type { IDSPPipeline, DSPResult, DemodMode } from './interfaces';
import {
  computeSpectrum,
  FMDemodulator,
  AMDemodulator,
  SSBDemodulator,
  DeemphasisFilter,
  DCBlocker,
  StatefulMovingAverage,
  FrequencyTranslator,
  decimate,
  getIFDecimationFactor,
} from './dsp';

const FFT_SIZE = 1024;
const AUDIO_SAMPLE_RATE = 48000;

/**
 * In-place quickselect — returns the k-th smallest element (0-indexed) of `arr`,
 * reordering it. O(n) average, vs O(n log n) for a full sort when only one
 * order statistic (the noise-floor percentile) is needed.
 */
function quickSelect(arr: Float32Array, k: number): number {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo < hi) {
    const pivot = arr[(lo + hi) >> 1];
    let i = lo;
    let j = hi;
    while (i <= j) {
      while (arr[i] < pivot) i++;
      while (arr[j] > pivot) j--;
      if (i <= j) {
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
        i++;
        j--;
      }
    }
    if (k <= j) hi = j;
    else if (k >= i) lo = i;
    else break;
  }
  return arr[k];
}
// HackRF PLL settles within ~1-2ms of entering RX mode. 10,000 samples at
// 8 MS/s = 1.25ms — enough to absorb DC transients without adding noticeable
// startup delay. The old 100k value (12.5ms) was overly conservative.
const SAMPLES_TO_DISCARD = 10_000;

export class DSPPipeline implements IDSPPipeline {
  private mode: DemodMode;
  private sampleRate: number;
  private offsetHz: number;

  // Demodulators
  private fmDemod = new FMDemodulator();
  private amDemod = new AMDemodulator();
  private usbDemod = new SSBDemodulator(true);
  private lsbDemod = new SSBDemodulator(false);

  // Filters
  private dcBlocker = new DCBlocker();
  private freqTranslator = new FrequencyTranslator();
  private deemphasisFilter: DeemphasisFilter | null = null;
  private lastEffectiveAudioRate = 0;

  // Stateful LPFs
  private iqLPFI: StatefulMovingAverage | null = null;
  private iqLPFQ: StatefulMovingAverage | null = null;
  private audioLPF: StatefulMovingAverage | null = null;

  // FFT accumulation buffer
  private iqBuffer = {
    i: new Float32Array(FFT_SIZE * 2),
    q: new Float32Array(FFT_SIZE * 2),
    offset: 0,
  };

  // Reusable IQ sample buffer
  private iqSampleBuf = { i: new Float32Array(8192), q: new Float32Array(8192) };

  // Reusable scratch for the noise-floor selection (avoids a per-block copy+sort)
  private noiseScratch = new Float32Array(FFT_SIZE);

  // Startup transient discard
  private samplesDiscarded = 0;

  constructor(mode: DemodMode, sampleRate: number, offsetHz: number) {
    this.mode = mode;
    this.sampleRate = sampleRate;
    this.offsetHz = offsetHz;
    if (offsetHz !== 0) {
      this.freqTranslator.setOffset(offsetHz, sampleRate);
    }
  }

  process(rawIQ: Int8Array): DSPResult {
    const numSamples = Math.floor(rawIQ.length / 2);

    // Startup discard window — count samples and skip audio until threshold cleared.
    // Increment BEFORE the check so the counter advances even on the crossing transfer.
    const wasInWarmUp = this.samplesDiscarded < SAMPLES_TO_DISCARD;
    if (wasInWarmUp) {
      this.samplesDiscarded += numSamples;
    }
    const inWarmUp = wasInWarmUp;

    // Convert Int8 IQ → Float32
    if (this.iqSampleBuf.i.length < numSamples) {
      this.iqSampleBuf.i = new Float32Array(numSamples);
      this.iqSampleBuf.q = new Float32Array(numSamples);
    }
    const iSamples = this.iqSampleBuf.i.subarray(0, numSamples);
    const qSamples = this.iqSampleBuf.q.subarray(0, numSamples);

    for (let i = 0; i < numSamples; i++) {
      iSamples[i] = rawIQ[i * 2] / 128.0;
      qSamples[i] = rawIQ[i * 2 + 1] / 128.0;
    }

    // DC blocker
    this.dcBlocker.process(iSamples, qSamples);

    // Frequency translation
    this.freqTranslator.translate(iSamples, qSamples);

    // --- FFT for spectrum display ---
    const buf = this.iqBuffer;
    const copyLen = Math.min(numSamples, buf.i.length - buf.offset);
    buf.i.set(iSamples.subarray(0, copyLen), buf.offset);
    buf.q.set(qSamples.subarray(0, copyLen), buf.offset);
    buf.offset += copyLen;

    let spectrumData: Float32Array;
    let signalStrength = -100;
    let peak = -100;
    let noiseFloor = -100;

    if (buf.offset >= FFT_SIZE) {
      spectrumData = computeSpectrum(
        buf.i.subarray(0, FFT_SIZE),
        buf.q.subarray(0, FFT_SIZE),
        FFT_SIZE,
      );
      buf.offset = 0;

      // Compute signal stats
      let sum = 0;
      peak = -200;
      for (let i = 0; i < spectrumData.length; i++) {
        const v = spectrumData[i];
        sum += v;
        if (v > peak) peak = v;
      }
      signalStrength = Math.max(-120, sum / spectrumData.length);

      // Noise floor: ~12.5th-percentile bin (median of the lowest 25%). Select it
      // in O(n) on a reusable scratch buffer rather than sorting a fresh copy of
      // all 1024 bins every block (~976×/sec). Same value, no per-block garbage.
      const nf = this.noiseScratch;
      nf.set(spectrumData);
      const quarterLen = Math.floor(nf.length / 4);
      const midIdx = Math.floor(quarterLen / 2);
      noiseFloor = quickSelect(nf, midIdx);
    } else {
      // Not enough data for FFT yet — return zero spectrum
      spectrumData = new Float32Array(FFT_SIZE);
      spectrumData.fill(-120);
      noiseFloor = -120;
      signalStrength = -120;
      peak = -120;
    }

    // During warm-up, skip audio production
    if (inWarmUp) {
      return {
        spectrumData,
        audioSamples: new Float32Array(0),
        audioSampleRate: AUDIO_SAMPLE_RATE,
        signalStrength,
        peak,
        noiseFloor,
      };
    }

    // --- Demodulation ---
    const iqDecimFactor = getIFDecimationFactor(this.sampleRate, this.mode);
    let demodI: Float32Array = iSamples;
    let demodQ: Float32Array = qSamples;

    if (iqDecimFactor > 1) {
      // Anti-alias moving average before subsampling. StatefulMovingAverage uses
      // a running sum, so it is O(1)/sample regardless of tap count — match taps
      // to the decimation factor for a cutoff near the output Nyquist (capped to
      // bound history memory). The old flat 64-tap cap left SSB/CW (factor ~167)
      // filtering only to ~125 kHz while decimating to ~48 kHz → aliasing.
      const iqTaps = Math.min(iqDecimFactor, 512);
      if (!this.iqLPFI || this.iqLPFI.taps !== iqTaps) {
        this.iqLPFI = new StatefulMovingAverage(iqTaps);
        this.iqLPFQ = new StatefulMovingAverage(iqTaps);
      }
      const filtI = this.iqLPFI.process(iSamples);
      const filtQ = this.iqLPFQ!.process(qSamples);
      demodI = decimate(filtI, iqDecimFactor);
      demodQ = decimate(filtQ, iqDecimFactor);
    }

    let audioSamples: Float32Array;
    switch (this.mode) {
      case 'FM': case 'WFM':
        audioSamples = this.fmDemod.demodulate(demodI, demodQ); break;
      case 'AM':
        audioSamples = this.amDemod.demodulate(demodI, demodQ); break;
      case 'USB': case 'CW':
        audioSamples = this.usbDemod.demodulate(demodI, demodQ); break;
      case 'LSB':
        audioSamples = this.lsbDemod.demodulate(demodI, demodQ); break;
      case 'RAW':
        audioSamples = new Float32Array(demodI); break;
      default:
        audioSamples = this.fmDemod.demodulate(demodI, demodQ);
    }

    // Final decimation to audio rate
    const effectiveIFRate = this.sampleRate / iqDecimFactor;
    const audioDecimFactor = Math.max(1, Math.round(effectiveIFRate / AUDIO_SAMPLE_RATE));
    if (audioDecimFactor > 1) {
      if (!this.audioLPF || this.audioLPF.taps !== audioDecimFactor) {
        this.audioLPF = new StatefulMovingAverage(audioDecimFactor);
      }
      audioSamples = this.audioLPF.process(audioSamples);
      audioSamples = decimate(audioSamples, audioDecimFactor);
    }

    // Calculate actual audio rate
    const audioSampleRate = Math.round(
      (audioSamples.length * this.sampleRate) / numSamples,
    );

    // FM de-emphasis. Skip empty frames — a computed audioSampleRate of 0 would
    // otherwise collide with the initial lastEffectiveAudioRate===0 sentinel and
    // leave the filter unbuilt, so `deemphasisFilter.process()` would deref null.
    if ((this.mode === 'FM' || this.mode === 'WFM') && audioSamples.length > 0) {
      if (!this.deemphasisFilter || audioSampleRate !== this.lastEffectiveAudioRate) {
        this.lastEffectiveAudioRate = audioSampleRate;
        this.deemphasisFilter = new DeemphasisFilter(audioSampleRate);
      }
      this.deemphasisFilter.process(audioSamples);
    }

    return {
      spectrumData,
      audioSamples,
      audioSampleRate: audioSampleRate || AUDIO_SAMPLE_RATE,
      signalStrength,
      peak,
      noiseFloor,
    };
  }

  setMode(mode: DemodMode): void {
    this.mode = mode;
    // Reset demodulator state when switching modes
    this.fmDemod.reset();
    this.amDemod.reset();
    this.deemphasisFilter = null;
    this.lastEffectiveAudioRate = 0;
    this.iqLPFI = null;
    this.iqLPFQ = null;
    this.audioLPF = null;
  }

  setSampleRate(hz: number): void {
    this.sampleRate = hz;
    this.iqLPFI = null;
    this.iqLPFQ = null;
    this.audioLPF = null;
    this.deemphasisFilter = null;
    this.lastEffectiveAudioRate = 0;
    if (this.offsetHz !== 0) {
      this.freqTranslator.setOffset(this.offsetHz, hz);
    }
  }

  setOffset(hz: number): void {
    this.offsetHz = hz;
    this.freqTranslator.setOffset(hz, this.sampleRate);
  }

  reset(): void {
    this.samplesDiscarded = 0;
    this.fmDemod.reset();
    this.amDemod.reset();
    this.dcBlocker.reset();
    this.freqTranslator.reset();
    this.deemphasisFilter = null;
    this.lastEffectiveAudioRate = 0;
    this.iqLPFI = null;
    this.iqLPFQ = null;
    this.audioLPF = null;
    this.iqBuffer.offset = 0;
  }
}
