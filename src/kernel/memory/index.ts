export * from './types.js';
export * from './request.js';
export * from './ports.js';
export { KnowledgeStore } from './knowledge.js';
export { MemoryGateway } from './gateway.js';
export { TaskMemoryCoordinator } from './coordinator.js';
export { ProjectionMaintenance } from './projection.js';
import type { MemoryBindingPort, MemoryDependencies } from './ports.js';
import { KnowledgeStore } from './knowledge.js';
import { MemoryGateway } from './gateway.js';
import { TaskMemoryCoordinator } from './coordinator.js';
import { ProjectionMaintenance } from './projection.js';

export function createMemoryServices(deps: MemoryDependencies, bindings?: MemoryBindingPort) {
  const knowledge = new KnowledgeStore(deps);
  const maintenance = new ProjectionMaintenance(deps, knowledge);
  knowledge.onChanged((fact, previous) => maintenance.factChanged(fact, previous));
  const gateway = new MemoryGateway(deps, knowledge);
  const coordinator = new TaskMemoryCoordinator(deps, gateway, bindings);
  return { knowledge, gateway, coordinator, maintenance };
}
