import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentSdkSchedulerDeps } from './agentSdkScheduler';

/** Machine-local receipts, isolated by hive and agent. Only Camp main writes them. */
export function agentSdkReceiptStore(dir: string): Required<Pick<AgentSdkSchedulerDeps, 'loadCompletedWork' | 'saveCompletedWork'>> {
  const pathFor = (agentId: string, scope: string): string => {
    const key = createHash('sha256').update(JSON.stringify([scope, agentId])).digest('hex');
    return join(dir, `${key}.json`);
  };
  return {
    loadCompletedWork: (agentId, scope) => {
      try { return JSON.parse(readFileSync(pathFor(agentId, scope), 'utf8')) as unknown; }
      catch { return undefined; }
    },
    saveCompletedWork: (agentId, work, scope) => {
      const path = pathFor(agentId, scope);
      const tmp = `${path}.${process.pid}.tmp`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(work), { mode: 0o600 });
      renameSync(tmp, path);
    }
  };
}
