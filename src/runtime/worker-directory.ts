import type { Repository } from '../kernel/shared/ports.js';
import type { NativeWorkerHarness } from '../kernel/shared/worker-preset.js';
import type { WorkerGateway } from '../kernel/execution/contracts.js';
import { harnessProfileDescriptors } from './profiles.js';
import type { WorkerCatalogEntry } from './worker-catalog.js';

interface CatalogRecord {
  id: string;
  entries: WorkerCatalogEntry[];
  pending?: string;
}

/** The last observed node catalog survives disconnection. Only its owning node acknowledges a refresh. */
export class WorkerDirectory {
  constructor(private readonly records: Repository<CatalogRecord>) {}
  read(nodeId: string) {
    return (
      this.records.get('worker-catalog:' + nodeId) ?? {
        id: 'worker-catalog:' + nodeId,
        entries: [],
        pending: undefined,
      }
    );
  }
  request(nodeId: string, requestId: string) {
    const previous = this.read(nodeId);
    const pending = previous.pending ?? requestId;
    this.records.save({ ...previous, pending });
    return pending;
  }
  update(nodeId: string, entries: WorkerCatalogEntry[], acknowledgement?: string) {
    const previous = this.read(nodeId);
    const pending = previous.pending === acknowledgement ? undefined : previous.pending;
    if (pending === previous.pending && JSON.stringify(previous.entries) === JSON.stringify(entries)) return;
    this.records.save({ ...previous, entries, pending });
  }
}
export function availableWorkerHarnesses(
  enabled: readonly NativeWorkerHarness[],
  entries: WorkerCatalogEntry[],
) {
  return enabled.filter((harness) => {
    const entry = entries.find((candidate) => candidate.harness === harness);
    // SDK Workers can start before the first inventory refresh. A later negative probe is authoritative.
    if (harness === 'pi' || harness === 'dsh')
      return !entry || (entry.enabled && (entry.status === 'installed' || entry.status === 'ready'));
    return entry?.enabled && entry.status === 'ready';
  });
}
/** Both local placement and remote heartbeats advertise profiles only for available Workers. */
export function workerNodeAdvertisement(
  nodeId: string,
  gateway: Pick<WorkerGateway, 'capabilities'>,
  harnesses: NativeWorkerHarness[],
  profiles: { pi: Record<string, { revision?: string }>; dsh?: Record<string, { revision?: string }> },
) {
  return {
    harnesses,
    agentProfiles: harnesses.flatMap((harness) =>
      harnessProfileDescriptors(
        harness,
        harness === 'pi' || harness === 'dsh' ? (profiles[harness] ?? {}) : { default: { revision: '1' } },
      ),
    ),
    harnessCapabilities: Object.fromEntries(
      harnesses.map((harness) => [harness, gateway.capabilities({ nodeId, harness })]),
    ),
  };
}
