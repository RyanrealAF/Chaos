
import React, { useState, useRef, useCallback, useEffect } from 'react';
import { loadAudioFile, detectOnsets, generateMIDI, downloadMIDI, estimateBPM, applyFrequencySeparation } from './services/audioMidiService';
import { StatusType, Onset, SeparationMode } from './types';

const App: React.FC = () => {
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [audioBuffer, setAudioBuffer] = useState<AudioBuffer | null>(null);
  const [processedBuffer, setProcessedBuffer] = useState<AudioBuffer | null>(null); // Buffer after separation
  const [bpm, setBpm] = useState<number>(120);
  const [midiNote, setMidiNote] = useState<number>(36); // C1 (MIDI note for Kick Drum)
  const [velocity, setVelocity] = useState<number>(90); // Default velocity
  const [dynamicVelocity, setDynamicVelocity] = useState<boolean>(false);
  const [separationMode, setSeparationMode] = useState<SeparationMode>('original');
  const [outputName, setOutputName] = useState<string>('output'); // .mid will be added by service
  const [statusMessage, setStatusMessage] = useState<string>('');
  const [statusType, setStatusType] = useState<StatusType>('');
  const [processingProgress, setProcessingProgress] = useState<number>(0);
  const [isConverting, setIsConverting] = useState<boolean>(false);

  const audioContextRef = useRef<AudioContext | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const waveformCanvasRef = useRef<HTMLCanvasElement>(null); // Ref for the waveform canvas

  // Initialize AudioContext on mount and ensure it's resumed
  useEffect(() => {
    const initAudioContext = () => {
      if (!audioContextRef.current) {
        audioContextRef.current = new AudioContext();
        if (audioContextRef.current.state === 'suspended') {
          const resume = () => {
            audioContextRef.current?.resume();
            document.removeEventListener('click', resume);
          };
          document.addEventListener('click', resume);
        }
      }
    };

    initAudioContext();

    return () => {
      if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
        audioContextRef.current.close();
        audioContextRef.current = null;
      }
    };
  }, []);

  // Function to draw the waveform on the canvas
  const drawWaveform = useCallback((buffer: AudioBuffer, canvas: HTMLCanvasElement | null) => {
    if (!canvas || !buffer) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const width = canvas.width;
    const height = canvas.height;
    ctx.clearRect(0, 0, width, height);

    const data = buffer.getChannelData(0); // Get data from the first channel
    const step = Math.ceil(data.length / width); // Number of samples per pixel
    const amp = height / 2; // Midpoint for drawing

    ctx.strokeStyle = '#00b8d4'; // Use primary color
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, amp);

    for (let i = 0; i < width; i++) {
      let min = 1.0;
      let max = -1.0;
      for (let j = 0; j < step; j++) {
        const datum = data[(i * step) + j];
        if (datum < min) min = datum;
        if (datum > max) max = datum;
      }
      ctx.lineTo(i, (1 + min) * amp); // Draw lower envelope
      ctx.lineTo(i, (1 + max) * amp); // Draw upper envelope
    }
    ctx.stroke();
  }, []);

  const processAudioForConversion = useCallback(async (buffer: AudioBuffer) => {
    if (!audioContextRef.current) {
      throw new Error("AudioContext not initialized.");
    }

    let currentBuffer = buffer;
    
    // Stage 2: Apply Frequency Separation (5-25% progress)
    if (separationMode !== 'original') {
      setStatusMessage(`Applying ${separationMode} filter...`);
      setStatusType('active');
      currentBuffer = await applyFrequencySeparation(
        buffer,
        audioContextRef.current,
        separationMode,
        (p) => setProcessingProgress(5 + p * 0.20) // Scale 0-100 to 5-25
      );
    }
    setProcessingProgress(25);
    setStatusMessage(`Filter applied. Estimating BPM...`);

    // Stage 3: Estimate BPM (25-45% progress)
    const estimatedBPM = await estimateBPM(currentBuffer, (p) => setProcessingProgress(25 + p * 0.20)); // Scale 0-100 to 25-45
    setBpm(Math.round(estimatedBPM)); // Update BPM state with estimated value
    setProcessingProgress(45);
    setStatusMessage(`Estimated BPM: ${Math.round(estimatedBPM)}. File ready.`);
    setStatusType('success');
    setProcessedBuffer(currentBuffer); // Store the processed buffer for later conversion
    
  }, [separationMode]);


  const handleFileChange = useCallback(async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) {
      setAudioFile(file);
      setStatusMessage(`Loading ${file.name}...`);
      setStatusType('active');
      setProcessingProgress(0);
      setProcessedBuffer(null); // Clear previous processed buffer
      try {
        if (!audioContextRef.current) {
          throw new Error("AudioContext not initialized.");
        }
        
        // Stage 1: Load Audio File (0-5% progress)
        const buffer = await loadAudioFile(file, audioContextRef.current);
        setAudioBuffer(buffer);
        setProcessingProgress(5);
        
        await processAudioForConversion(buffer);

      } catch (error) {
        console.error("Error loading or processing audio file:", error);
        setStatusMessage(`Error: ${(error as Error).message}`);
        setStatusType('error');
        setAudioBuffer(null);
        setAudioFile(null);
        setProcessingProgress(0);
      }
    } else {
      setAudioFile(null);
      setAudioBuffer(null);
      setProcessedBuffer(null);
      setStatusMessage('No file selected.');
      setStatusType('');
      setProcessingProgress(0);
    }
  }, [processAudioForConversion]);

  // Re-run separation and BPM estimation if separationMode changes after file is loaded
  useEffect(() => {
    if (audioBuffer && !isConverting) {
      processAudioForConversion(audioBuffer);
    }
  }, [separationMode, audioBuffer, isConverting, processAudioForConversion]);

  // Effect to draw waveform when audioBuffer or processedBuffer updates
  useEffect(() => {
    const canvas = waveformCanvasRef.current;
    if (canvas && audioBuffer) {
      // Prioritize drawing the processed buffer if available, otherwise draw the original
      const bufferToDraw = processedBuffer || audioBuffer;
      drawWaveform(bufferToDraw, canvas);
    } else if (canvas) {
      // Clear canvas if no audioBuffer
      const ctx = canvas.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  }, [audioBuffer, processedBuffer, drawWaveform]);


  const handleConvert = useCallback(async () => {
    if (!processedBuffer) {
      setStatusMessage('Please load an audio file first and wait for processing.');
      setStatusType('error');
      return;
    }

    setIsConverting(true);
    setStatusMessage('Analyzing audio for onsets...');
    setStatusType('active');
    // Ensure progress starts from 45% after file loading/separation/BPM estimation
    setProcessingProgress(45); 

    try {
      // Stage 4: Detect Onsets (45-80% progress)
      const onsets: Onset[] = await detectOnsets(
        processedBuffer,
        (p) => setProcessingProgress(45 + p * 0.35), // Scale 0-100 to 45-80
        dynamicVelocity
      );

      if (onsets.length === 0) {
        setStatusMessage('No onsets detected. Try a different file or adjust parameters.');
        setStatusType('error');
        setIsConverting(false);
        setProcessingProgress(45); // Reset to start of conversion stage
        return;
      }

      setStatusMessage(`Detected ${onsets.length} onsets. Generating MIDI...`);

      // Stage 5: Generate MIDI (80-100% progress)
      const midiData: Uint8Array = generateMIDI(
        onsets,
        bpm,
        midiNote,
        velocity,
        (p) => setProcessingProgress(80 + p * 0.20) // Scale 0-100 to 80-100
      );

      downloadMIDI(midiData, outputName);
      setStatusMessage('MIDI file generated and downloaded successfully!');
      setStatusType('success');
      setProcessingProgress(100);
    } catch (error) {
      console.error("Error during conversion:", error);
      setStatusMessage(`Conversion failed: ${(error as Error).message}`);
      setStatusType('error');
      setProcessingProgress(0); // Reset progress on error
    } finally {
      setIsConverting(false);
    }
  }, [processedBuffer, bpm, midiNote, velocity, dynamicVelocity, outputName]);

  const handleBpmChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = parseInt(e.target.value);
    if (!isNaN(value) && value >= 1 && value <= 500) {
      setBpm(value);
    }
  }, []);

  const handleMidiNoteChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = parseInt(e.target.value);
    if (!isNaN(value) && value >= 0 && value <= 127) {
      setMidiNote(value);
    }
  }, []);

  const handleVelocityChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const value = parseInt(e.target.value);
    if (!isNaN(value) && value >= 1 && value <= 127) {
      setVelocity(value);
    }
  }, []);

  const handleDynamicVelocityChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setDynamicVelocity(e.target.checked);
  }, []);

  const handleOutputNameChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    setOutputName(e.target.value);
  }, []);

  const handleSeparationModeChange = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    setSeparationMode(e.target.value as SeparationMode);
  }, []);

  const statusColorClass = {
    active: 'text-primary',
    success: 'text-successColor',
    error: 'text-errorColor',
    '': 'text-secondarytext',
  }[statusType];

  return (
    <div
      className="bg-cardbg p-8 rounded-lg shadow-xl border border-primary max-w-lg w-full transform transition-all duration-300 hover:scale-[1.01]"
      role="main"
      aria-label="Audio to MIDI Converter"
    >
      <h1 className="text-3xl font-bold mb-6 text-center text-primary animate-pulse-slow">
        <span aria-hidden="true">♫</span> AUDIO → MIDI <span aria-hidden="true">♬</span>
      </h1>
      <p className="text-secondarytext text-center mb-8">
        Convert audio onsets into MIDI triggers for visual synchronization.
      </p>

      {/* File Input */}
      <div className="mb-6">
        <label htmlFor="audio-file-upload" className="block text-sm font-medium text-secondarytext mb-2">
          1. Upload Audio File (WAV, MP3, OGG)
        </label>
        <input
          type="file"
          accept="audio/*"
          ref={fileInputRef}
          onChange={handleFileChange}
          className="hidden"
          id="audio-file-upload"
          aria-label="Upload audio file"
        />
        <button
          onClick={() => fileInputRef.current?.click()}
          className="w-full bg-inputbg hover:bg-gray-800 text-primary py-2 px-4 rounded transition duration-200 ease-in-out focus:outline-none focus:ring-2 focus:ring-primary focus:ring-opacity-50"
          aria-controls="audio-file-upload"
          aria-label="Browse for audio file"
        >
          {audioFile ? `File Selected: ${audioFile.name}` : 'Browse Files'}
        </button>
        {audioFile && (
          <p className="mt-2 text-sm text-secondarytext text-center">
            {audioFile.name} ({(audioFile.size / 1024 / 1024).toFixed(2)} MB)
          </p>
        )}
      </div>

      {/* Waveform Visualization */}
      <div className="mb-6">
        <canvas
          ref={waveformCanvasRef}
          width="400"
          height="100"
          className="bg-inputbg border border-gray-700 rounded w-full"
          aria-label="Audio waveform visualization"
        ></canvas>
        <p className="mt-2 text-xs text-secondarytext text-center">
          Visual representation of the audio waveform.
        </p>
      </div>

      {/* Audio Source Isolation */}
      <div className="mb-6">
        <label htmlFor="separationMode" className="block text-sm font-medium text-secondarytext mb-2">
          2. Audio Source Isolation (for Onset Detection)
        </label>
        <select
          id="separationMode"
          value={separationMode}
          onChange={handleSeparationModeChange}
          className="w-full p-2 bg-inputbg border border-gray-700 rounded text-primary focus:outline-none focus:ring-1 focus:ring-primary"
          aria-label="Select audio source for onset detection"
          disabled={!audioBuffer || isConverting}
        >
          <option value="original">Original Audio</option>
          <option value="bass">Bass Frequencies</option>
          <option value="mids">Mid Frequencies</option>
          <option value="treble">Treble Frequencies</option>
        </select>
        <p className="mt-2 text-xs text-secondarytext">
          Focus onset detection on specific frequency bands (e.g., 'Bass' for kick drums).
        </p>
      </div>

      {/* Conversion Settings */}
      <div className="mb-6 grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <label htmlFor="bpm" className="block text-sm font-medium text-secondarytext mb-1">
            3. BPM
          </label>
          <input
            type="number"
            id="bpm"
            value={bpm}
            onChange={handleBpmChange}
            min="1"
            max="500"
            className="w-full p-2 bg-inputbg border border-gray-700 rounded text-primary focus:outline-none focus:ring-1 focus:ring-primary"
            aria-label="Set Beats Per Minute"
          />
        </div>
        <div>
          <label htmlFor="midiNote" className="block text-sm font-medium text-secondarytext mb-1">
            MIDI Note (0-127)
          </label>
          <input
            type="number"
            id="midiNote"
            value={midiNote}
            onChange={handleMidiNoteChange}
            min="0"
            max="127"
            className="w-full p-2 bg-inputbg border border-gray-700 rounded text-primary focus:outline-none focus:ring-1 focus:ring-primary"
            aria-label="Set MIDI Note Number"
          />
        </div>
        <div>
          <label htmlFor="velocity" className="block text-sm font-medium text-secondarytext mb-1">
            Velocity (1-127)
          </label>
          <input
            type="number"
            id="velocity"
            value={velocity}
            onChange={handleVelocityChange}
            min="1"
            max="127"
            className="w-full p-2 bg-inputbg border border-gray-700 rounded text-primary focus:outline-none focus:ring-1 focus:ring-primary"
            aria-label="Set MIDI Velocity"
          />
        </div>
        <div className="flex items-center mt-6">
          <input
            type="checkbox"
            id="dynamicVelocity"
            checked={dynamicVelocity}
            onChange={handleDynamicVelocityChange}
            className="form-checkbox h-4 w-4 text-primary bg-inputbg border-gray-700 rounded focus:ring-primary"
            aria-label="Enable dynamic velocity based on onset strength"
          />
          <label htmlFor="dynamicVelocity" className="ml-2 text-sm text-secondarytext">
            Dynamic Velocity
          </label>
        </div>
      </div>

      {/* Output Name */}
      <div className="mb-8">
        <label htmlFor="outputName" className="block text-sm font-medium text-secondarytext mb-1">
          Output MIDI File Name (e.g., my_track)
        </label>
        <input
          type="text"
          id="outputName"
          value={outputName}
          onChange={handleOutputNameChange}
          placeholder="output"
          className="w-full p-2 bg-inputbg border border-gray-700 rounded text-primary focus:outline-none focus:ring-1 focus:ring-primary"
          aria-label="Enter desired output MIDI file name"
        />
      </div>

      {/* Convert Button */}
      <button
        onClick={handleConvert}
        disabled={!processedBuffer || isConverting}
        className={`w-full py-3 px-4 rounded text-lg font-bold transition duration-200 ease-in-out
          ${!processedBuffer || isConverting
            ? 'bg-gray-700 text-gray-500 cursor-not-allowed'
            : 'bg-primary text-darkbg hover:bg-opacity-80 focus:outline-none focus:ring-2 focus:ring-primary focus:ring-opacity-75'
          }`}
        aria-live="polite"
        aria-busy={isConverting}
        aria-label={isConverting ? "Converting..." : "Convert Audio to MIDI"}
      >
        {isConverting ? (
          <span className="flex items-center justify-center">
            <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-darkbg" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
            </svg>
            Converting...
          </span>
        ) : (
          'Convert Audio to MIDI'
        )}
      </button>

      {/* Progress Bar */}
      {processingProgress > 0 && (
        <div className="mt-6">
          <div className="w-full bg-inputbg rounded-full h-2.5">
            <div
              className="bg-primary h-2.5 rounded-full transition-all duration-300 ease-out"
              style={{ width: `${processingProgress}%` }}
              role="progressbar"
              aria-valuenow={processingProgress}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="Conversion progress"
            ></div>
          </div>
          <p className="text-center text-sm mt-2 text-secondarytext" aria-live="polite">
            {Math.round(processingProgress)}% Complete
          </p>
        </div>
      )}

      {/* Status Message */}
      {statusMessage && (
        <p className={`mt-6 text-center text-sm ${statusColorClass}`} role="status" aria-live="assertive">
          {statusMessage}
        </p>
      )}
    </div>
  );
};

export default App;