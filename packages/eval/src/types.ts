export type CaseCategory = 'A' | 'B' | 'C' | 'D';

export interface CaseExpectations {
  /** Field display assertions. */
  field?: {
    name: string;
    colormap?: string;
    range?: [number, number];
    visible?: boolean;
  };
  slice?: {
    enabled: boolean;
    axis?: 'x' | 'y' | 'z';
    position?: number;
  };
  streamlines?: boolean;
  /** Entity name -> expected visibility. */
  visibility?: Record<string, boolean>;
  cameraPreset?: string;
  probesAtLeast?: number;
  capturesAtLeast?: number;
  reportsAtLeast?: number;
  captureWidth?: number;
  answerContains?: string[];
  maxSteps?: number;
  status?: 'done' | 'clarify' | 'aborted' | 'error';
}

export interface EvalCase {
  id: string;
  category: CaseCategory;
  instruction: string;
  expect: CaseExpectations;
  note?: string;
}

export interface CaseResult {
  case: EvalCase;
  passed: boolean;
  steps: number;
  durationMs: number;
  status: string;
  summary: string;
  reasons: string[];
  traceFile?: string;
  errorCode?: string;
}

export interface EvalReport {
  generatedAt: string;
  results: CaseResult[];
  successRate: number;
  passed: number;
  total: number;
  avgSteps: number;
  medianDurationMs: number;
  p95DurationMs: number;
}
