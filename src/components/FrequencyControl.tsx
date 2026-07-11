import { useState, useRef, useCallback } from 'react';
import { ChevronUp, ChevronDown } from 'lucide-react';

interface FrequencyControlProps {
  frequency: number;
  onChange: (freq: number) => void;
  centerFrequency: number;
  onCenterFrequencyChange: (freq: number) => void;
}

// Multipliers for frequency digits (GG.MMM.KKK format).
// The two GHz digits are tens-of-GHz (1e10) and ones-of-GHz (1e9); getting
// these wrong makes the GHz steppers move the wrong decade.
const freqMultipliers = [
  1e10,  // index 0: 10 GHz  (tens-of-GHz digit)
  1e9,   // index 1: 1 GHz   (ones-of-GHz digit)
  0,     // index 2: decimal point
  1e8,   // index 3: 100 MHz
  1e7,   // index 4: 10 MHz
  1e6,   // index 5: 1 MHz
  0,     // index 6: decimal point
  1e5,   // index 7: 100 kHz
  1e4,   // index 8: 10 kHz
  1e3,   // index 9: 1 kHz
];

type FreqControl = 'freq' | 'center';

const FrequencyControl = ({
  frequency,
  onChange,
  centerFrequency,
  onCenterFrequencyChange,
}: FrequencyControlProps) => {
  const [activeDigit, setActiveDigit] = useState<string | null>(null);
  const intervalRef = useRef<NodeJS.Timeout | null>(null);
  const frequencyRef = useRef(frequency);
  const centerFrequencyRef = useRef(centerFrequency);

  // Keep refs in sync with props
  frequencyRef.current = frequency;
  centerFrequencyRef.current = centerFrequency;

  const formatFrequency = (freq: number): string[] => {
    // Format as GG.MMM.KKK (8 digits: 2 GHz + 3 MHz + 3 kHz)
    // Supports 00.000.000 to 06.000.000 (6 GHz)
    const khz = Math.floor(freq / 1e3);
    const ghzPart = Math.floor(khz / 1e6);
    const mhzPart = Math.floor((khz % 1e6) / 1e3);
    const khzPart = khz % 1e3;

    const ghzStr = ghzPart.toString().padStart(2, '0');
    const mhzStr = mhzPart.toString().padStart(3, '0');
    const khzStr = khzPart.toString().padStart(3, '0');

    return [
      ...ghzStr.split(''),
      '.',
      ...mhzStr.split(''),
      '.',
      ...khzStr.split(''),
    ];
  };

  const adjustValue = useCallback((
    control: FreqControl,
    digitIndex: number,
    direction: 'up' | 'down'
  ) => {
    const multiplier = freqMultipliers[digitIndex];
    if (multiplier === 0) return;
    const delta = direction === 'up' ? multiplier : -multiplier;
    if (control === 'freq') {
      const newFreq = Math.max(0, Math.min(6e9, frequencyRef.current + delta));
      onChange(newFreq);
    } else {
      const newFreq = Math.max(0, Math.min(6e9, centerFrequencyRef.current + delta));
      onCenterFrequencyChange(newFreq);
    }
  }, [onChange, onCenterFrequencyChange]);

  const startContinuousAdjust = useCallback((
    control: FreqControl,
    digitIndex: number,
    direction: 'up' | 'down'
  ) => {
    adjustValue(control, digitIndex, direction);
    intervalRef.current = setInterval(() => {
      adjustValue(control, digitIndex, direction);
    }, 100);
  }, [adjustValue]);

  const stopContinuousAdjust = useCallback(() => {
    if (intervalRef.current) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
  }, []);

  const renderDigitControl = (
    digits: string[],
    control: FreqControl,
    label: string
  ) => {
    return (
      <div className="flex flex-col items-center">
        <div className="text-[9px] text-muted-foreground mb-1 uppercase tracking-wider">{label}</div>
        <div className="flex items-center gap-0.5">
          {digits.map((digit, index) => {
            const isDecimal = digit === '.';
            const digitKey = `${control}-${index}`;

            return (
              <div
                key={index}
                className={`relative ${isDecimal ? 'w-2' : 'w-5'} ${!isDecimal ? 'cursor-pointer' : ''}`}
                onMouseEnter={() => !isDecimal && setActiveDigit(digitKey)}
                onMouseLeave={(e) => {
                  const relatedTarget = e.relatedTarget as HTMLElement;
                  if (relatedTarget && e.currentTarget.contains(relatedTarget)) {
                    return;
                  }
                  setActiveDigit(null);
                  stopContinuousAdjust();
                }}
              >
                {!isDecimal && (
                  <button
                    onMouseDown={(e) => {
                      e.preventDefault();
                      startContinuousAdjust(control, index, 'up');
                    }}
                    onMouseUp={stopContinuousAdjust}
                    onMouseLeave={stopContinuousAdjust}
                    onMouseEnter={() => setActiveDigit(digitKey)}
                    className={`absolute -top-5 left-0 right-0 flex justify-center text-primary hover:text-accent transition-all ${
                      activeDigit === digitKey ? 'opacity-100 visible' : 'opacity-0 invisible'
                    }`}
                  >
                    <ChevronUp className="w-4 h-4" />
                  </button>
                )}

                <span
                  className={`frequency-display text-xl block text-center transition-colors ${
                    !isDecimal && activeDigit === digitKey ? 'text-accent' : ''
                  }`}
                >
                  {digit}
                </span>

                {!isDecimal && (
                  <button
                    onMouseDown={(e) => {
                      e.preventDefault();
                      startContinuousAdjust(control, index, 'down');
                    }}
                    onMouseUp={stopContinuousAdjust}
                    onMouseLeave={stopContinuousAdjust}
                    onMouseEnter={() => setActiveDigit(digitKey)}
                    className={`absolute -bottom-5 left-0 right-0 flex justify-center text-primary hover:text-accent transition-all ${
                      activeDigit === digitKey ? 'opacity-100 visible' : 'opacity-0 invisible'
                    }`}
                  >
                    <ChevronDown className="w-4 h-4" />
                  </button>
                )}
              </div>
            );
          })}
          <span className="text-sm text-muted-foreground ml-1 font-display">MHz</span>
        </div>
      </div>
    );
  };

  const freqDigits = formatFrequency(frequency);
  const centerDigits = formatFrequency(centerFrequency);

  return (
    <div className="panel">
      <div className="panel-header">Frequency Control</div>

      <div className="flex items-center justify-center gap-6 py-6">
        {renderDigitControl(centerDigits, 'center', 'Center')}
        {renderDigitControl(freqDigits, 'freq', 'Tuned')}
      </div>

      {/* Quick frequency buttons */}
      <div className="flex gap-2 mt-4 flex-wrap">
        {[
          { label: 'FM Radio', freq: 100e6 },
          { label: 'Air Band', freq: 118e6 },
          { label: 'VHF Marine', freq: 156e6 },
          { label: 'WiFi 2.4G', freq: 2.4e9 },
          { label: 'ISM 433', freq: 433e6 },
          { label: 'ISM 868', freq: 868e6 },
        ].map((preset) => (
          <button
            key={preset.label}
            onClick={() => onChange(preset.freq)}
            className="px-2 py-1 text-xs bg-secondary text-secondary-foreground rounded-sm hover:bg-primary hover:text-primary-foreground transition-colors"
          >
            {preset.label}
          </button>
        ))}
      </div>
    </div>
  );
};

export default FrequencyControl;
