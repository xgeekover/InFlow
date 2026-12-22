import type { RequestInput, RequestName, Responses, WorkbenchApi } from '../../shared/ipc.ts';

declare global {
  interface Window {
    workbench: WorkbenchApi;
  }
}

export class ApiError extends Error {
  readonly code: string;
  readonly issues: unknown;
  constructor(code: string, message: string, issues: unknown) {
    super(message);
    this.code = code;
    this.issues = issues;
  }
}

export async function call<K extends RequestName>(name: K, input: RequestInput<K>): Promise<Responses[K]> {
  const r = await window.workbench.invoke(name, input);
  if (r.ok) return r.data;
  throw new ApiError(r.error.code, r.error.message, r.error.issues);
}
