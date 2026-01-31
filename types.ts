
export interface Onset {
  time: number; // Time in seconds
  strength: number; // Raw strength of the onset
  normalizedStrength?: number; // Normalized strength for dynamic velocity
}

export type StatusType = 'active' | 'success' | 'error' | '';

export type SeparationMode = 'original' | 'bass' | 'mids' | 'treble';
