import { randomUUID } from 'node:crypto';
import type { AdapterManifest } from '../../core/port.ts';
import type { AiSettings, RunSnapshot, StepRow, TraceRow } from '../../shared/ipc.ts';
import type { Definitions, RunRecord, Scenario } from '../../shared/model.ts';
import { AppError } from '../../shared/rpc.ts';

export async function analyzeRun(
  ai: AiSettings,
  _key: string,
  _run: { run: RunRecord; snapshot: RunSnapshot; failed: StepRow[]; problems: TraceRow[] },
  _language: string,
  _signal: AbortSignal,
): Promise<string> {
  throw new AppError('aiOff', `AI is off ${ai.enabled}`);
}
export async function draftScenario(
  _ai: AiSettings,
  _key: string,
  _prompt: string,
  _defs: Definitions,
  _manifests: AdapterManifest[],
  _language: string,
  _signal: AbortSignal,
): Promise<Scenario> {
  throw new AppError('aiOff', randomUUID());
}
