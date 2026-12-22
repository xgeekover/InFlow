import type { Environment } from './model.ts';

export const EMPTY_ENVIRONMENT: Environment = {
  id: 'simulation',
  name: 'Simulation',
  mode: 'simulation',
  bindings: {},
  variables: {},
};
