
import { Onset, StatusType, SeparationMode } from '../types';

/**
 * Encodes a value into MIDI variable-length format.
 * @param value The value to encode.
 * @returns An array of bytes representing the variable-length encoded value.
 */
function encodeVariableLength(value: number): number[] {
  const bytes: number[] = [];
  bytes.push(value & 0x7F);
  value >>= 7;

  while (value > 0) {
    bytes.unshift((value & 0x7F) | 0x80);
    value >>= 7;
  }
  return bytes;
}

/**
 * Loads and decodes an audio file into an AudioBuffer.
 * @param file The audio file to load.
 * @param audioContext The AudioContext to use for decoding.
 * @returns A Promise that resolves with the decoded AudioBuffer.
 */
export async function loadAudioFile(file: File, audioContext: AudioContext): Promise<AudioBuffer> {
  const arrayBuffer = await file.arrayBuffer();
  const audioBuffer = await audioContext.decodeAudioData(arrayBuffer);
  return audioBuffer;
}

/**
 * Applies a frequency separation filter to an AudioBuffer using an OfflineAudioContext.
 * @param buffer The AudioBuffer to filter.
 * @param audioContext The main AudioContext (used for cloning settings like sample rate).
 * @param mode The separation mode ('bass', 'mids', 'treble', or 'original').
 * @param setProgress A callback function to update progress (0-100 for this function's scope).
 * @returns A Promise that resolves with the filtered AudioBuffer.
 */
export async function applyFrequencySeparation(
  buffer: AudioBuffer,
  audioContext: AudioContext,
  mode: SeparationMode,
  setProgress: (progress: number) => void,
): Promise<AudioBuffer> {
  if (mode === 'original') {
    setProgress(100);
    return buffer;
  }

  const offlineCtx = new OfflineAudioContext(
    buffer.numberOfChannels,
    buffer.length,
    buffer.sampleRate,
  );

  const source = offlineCtx.createBufferSource();
  source.buffer = buffer;

  const filter = offlineCtx.createBiquadFilter();
  filter.type = 'lowpass'; // Default, will be updated

  switch (mode) {
    case 'bass':
      filter.type = 'lowpass';
      filter.frequency.value = 250; // Hz
      filter.Q.value = 1;
      break;
    case 'mids':
      filter.type = 'bandpass';
      filter.frequency.value = 1500; // Hz
      filter.Q.value = 0.7; // Bandwidth
      break;
    case 'treble':
      filter.type = 'highpass';
      filter.frequency.value = 3500; // Hz
      filter.Q.value = 1;
      break;
    default:
      console.error(`Unknown separation mode: ${mode}. Returning original buffer.`);
      setProgress(100);
      return buffer;
  }

  source.connect(filter);
  filter.connect(offlineCtx.destination);

  source.start(0);

  // Provide an initial progress for the start of rendering
  setProgress(50); 
  const renderedBuffer = await offlineCtx.startRendering();
  setProgress(100);
  return renderedBuffer;
}


/**
 * Estimates the Beats Per Minute (BPM) of an audio buffer.
 * Uses a simplified energy-based onset detection and autocorrelation.
 * @param buffer The AudioBuffer to analyze.
 * @param setProgress A callback function to update progress (0-100 for this function's scope).
 * @returns A Promise that resolves with the estimated BPM. Defaults to 120 if detection fails.
 */
export async function estimateBPM(
  buffer: AudioBuffer,
  setProgress: (progress: number) => void,
): Promise<number> {
  const channelData = buffer.getChannelData(0); // Use the first channel
  const sampleRate = buffer.sampleRate;
  const hopSize = 512; // Number of samples per frame
  const frameRate = sampleRate / hopSize; // frames per second

  const energies: number[] = [];
  for (let i = 0; i < channelData.length; i += hopSize) {
    const frame = channelData.slice(i, i + hopSize);
    const energy = frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length;
    energies.push(energy);

    // Report progress for energy calculation phase (0-50% of this function's progress)
    if (i % (hopSize * 100) === 0) {
      setProgress((i / channelData.length) * 50);
    }
  }

  if (energies.length === 0) {
    setProgress(100);
    return 120; // Default BPM if no energy frames
  }

  // Normalize energies for autocorrelation
  const maxEnergy = Math.max(...energies);
  const normalizedEnergies = energies.map(e => e / (maxEnergy || 1)); // Handle maxEnergy being 0

  // Define BPM range and corresponding lags for autocorrelation
  // 60 BPM = 1 beat/second => lag = 1 * frameRate
  // 200 BPM = 3.33 beats/second => lag = 0.3 * frameRate
  const maxLagFrames = Math.floor(frameRate * (60 / 60)); // Lag for 60 BPM
  const minLagFrames = Math.floor(frameRate * (60 / 200)); // Lag for 200 BPM

  // Use a segment of the energies for autocorrelation to balance performance and accuracy
  // Analyze up to ~10 seconds of feature data
  const correlationSegmentLength = Math.min(normalizedEnergies.length, Math.floor(sampleRate * 10 / hopSize));
  const segment = normalizedEnergies.slice(0, correlationSegmentLength);

  let bestLag = -1;
  let maxCorr = -Infinity; // Initialize with negative infinity

  // Loop through plausible lags
  for (let lag = minLagFrames; lag <= maxLagFrames && lag < segment.length; lag++) {
    if (lag <= 0) continue; // Skip non-positive lags

    let correlation = 0;
    for (let i = 0; i < segment.length - lag; i++) {
      correlation += segment[i] * segment[i + lag];
    }
    
    if (correlation > maxCorr) {
      maxCorr = correlation;
      bestLag = lag;
    }

    // Report progress for autocorrelation phase (50-100% of this function's progress)
    const correlationProgress = (lag - minLagFrames) / (maxLagFrames - minLagFrames);
    setProgress(50 + correlationProgress * 50);
  }

  if (bestLag > 0) {
    const beatPeriodSeconds = bestLag / frameRate;
    const estimatedBPM = 60 / beatPeriodSeconds;
    setProgress(100);
    return estimatedBPM;
  }
  
  setProgress(100);
  return 120; // Default if detection fails
}


/**
 * Detects onsets (transient attacks) in the audio buffer using a simple energy-based method.
 * @param buffer The AudioBuffer to analyze.
 * @param setProgress A callback function to update progress (0-100 for this function's scope).
 * @param dynamicVelocity Whether to calculate normalized strength for dynamic velocity.
 * @returns A Promise that resolves with an array of detected Onset objects.
 */
export async function detectOnsets(
  buffer: AudioBuffer,
  setProgress: (progress: number) => void,
  dynamicVelocity: boolean,
): Promise<Onset[]> {
  const channelData = buffer.getChannelData(0); // Use the first channel
  const sampleRate = buffer.sampleRate;

  const hopSize = 512; // Number of samples per frame
  const onsets: Onset[] = [];
  let prevEnergy = 0;
  const energyThreshold = 0.01; // Minimum energy to consider an onset
  const energyIncreaseFactor = 1.5; // How much energy must increase to be an onset

  for (let i = 0; i < channelData.length; i += hopSize) {
    const frame = channelData.slice(i, i + hopSize);
    const energy = frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length;

    // Detect sharp increase in energy
    if (energy > prevEnergy * energyIncreaseFactor && energy > energyThreshold) {
      const time = i / sampleRate;
      onsets.push({
        time: time,
        strength: energy,
      });
    }

    prevEnergy = energy;

    // Update local progress (0-100%)
    setProgress((i / channelData.length) * 100);
  }

  // Normalize strengths if dynamic velocity enabled
  if (dynamicVelocity && onsets.length > 0) {
    const maxStrength = Math.max(...onsets.map(o => o.strength));
    onsets.forEach(onset => {
      onset.normalizedStrength = onset.strength / (maxStrength || 1);
    });
  }

  setProgress(100);
  return onsets;
}

/**
 * Generates a MIDI file (Uint8Array) from a list of onsets.
 * @param onsets An array of Onset objects.
 * @param bpm Beats per minute for the MIDI file.
 * @param midiNote The MIDI note number to use for all onsets.
 * @param baseVelocity The base velocity for MIDI notes (1-127).
 * @param setProgress A callback function to update progress (0-100 for this function's scope).
 * @returns A Uint8Array representing the MIDI file.
 */
export function generateMIDI(
  onsets: Onset[],
  bpm: number,
  midiNote: number,
  baseVelocity: number,
  setProgress: (progress: number) => void,
): Uint8Array {
  // MIDI file structure (simplified Type 0)
  const ticksPerBeat = 480;
  const microsecondsPerBeat = Math.round(60000000 / bpm); // microseconds per quarter note

  const tracks: number[][] = [];

  // Track header with tempo
  const tempoBytes = [
    (microsecondsPerBeat >> 16) & 0xFF,
    (microsecondsPerBeat >> 8) & 0xFF,
    microsecondsPerBeat & 0xFF,
  ];

  // MIDI Track 0 - Tempo and Notes
  const track0Events: number[] = [
    0x00, 0xFF, 0x51, 0x03, ...tempoBytes, // Set tempo meta event
  ];

  let currentTick = 0;

  onsets.forEach((onset, i) => {
    // Calculate target tick based on onset time
    const targetTick = Math.round((onset.time * 1000000 / microsecondsPerBeat) * ticksPerBeat);
    const deltaTickToOnset = Math.max(0, targetTick - currentTick);

    const velocity = onset.normalizedStrength
      ? Math.max(1, Math.min(127, Math.round(onset.normalizedStrength * baseVelocity)))
      : baseVelocity;

    // Note On event
    track0Events.push(
      ...encodeVariableLength(deltaTickToOnset),
      0x90, midiNote, velocity,
    );
    currentTick = targetTick;

    // Note Off event after a short duration (e.g., 10 ticks)
    const noteDurationTicks = 10;
    track0Events.push(
      ...encodeVariableLength(noteDurationTicks),
      0x80, midiNote, 0, // Velocity 0 for Note Off
    );
    currentTick += noteDurationTicks;

    // Update local progress (0-100%)
    setProgress(((i + 1) / onsets.length) * 100);
  });

  // End of track meta event
  track0Events.push(0x00, 0xFF, 0x2F, 0x00);
  tracks.push(track0Events);

  setProgress(100);

  // Flatten track data
  const trackData = tracks.flat();

  // Build MIDI file
  const header = [
    0x4D, 0x54, 0x68, 0x64, // "MThd"
    0x00, 0x00, 0x00, 0x06, // Header length (6 bytes)
    0x00, 0x00, // Format 0 (single track)
    0x00, 0x01, // 1 track
    (ticksPerBeat >> 8) & 0xFF, ticksPerBeat & 0xFF, // Ticks per beat
  ];

  const trackHeader = [
    0x4D, 0x54, 0x72, 0x6B, // "MTrk"
    (trackData.length >> 24) & 0xFF,
    (trackData.length >> 16) & 0xFF,
    (trackData.length >> 8) & 0xFF,
    trackData.length & 0xFF,
  ];

  return new Uint8Array([...header, ...trackHeader, ...trackData]);
}

/**
 * Triggers a download of the generated MIDI data.
 * @param data The MIDI data as a Uint8Array.
 * @param filename The desired filename for the downloaded file.
 */
export function downloadMIDI(data: Uint8Array, filename: string): void {
  const blob = new Blob([data], { type: 'audio/midi' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.mid') ? filename : `${filename}.mid`;
  document.body.appendChild(a); // Append to body to make it clickable in some browsers
  a.click();
  document.body.removeChild(a); // Clean up
  URL.revokeObjectURL(url);
}