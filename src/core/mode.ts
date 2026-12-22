import type { Binding, Environment } from '../shared/model.ts';

/** The only place that turns Real / Simulation / Hybrid into a per-system choice. */
export function bindingOf(environment: Environment, systemId: string): Binding {
  if (environment.mode === 'real') return 'real';
  if (environment.mode === 'simulation') return 'virtual';
  return environment.bindings[systemId] ?? 'virtual';
}
