import type { RunSnapshot } from '../../shared/ipc.ts';
import type { RunRecord } from '../../shared/model.ts';
import type { StorageClient } from '../storage-client.ts';

export async function writeReport(
  _s: StorageClient,
  _r: RunRecord,
  _n: RunSnapshot,
  _f: string,
  _l: string,
  _p: string,
): Promise<void> {}
