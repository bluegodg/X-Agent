import type { DurableStore } from '../../../communication/index.js';
import type { Entity, Repository, UnitOfWork } from '../../../kernel/shared/ports.js';

const collectionMap = {
  'communication.peers': 'peers',
  'communication.channels': 'channels',
  'communication.inbox': 'inbox',
  'communication.outbox': 'outbox',
} as const;
export interface CommunicationRepositories {
  peers: Repository<Entity>;
  channels: Repository<Entity>;
  inbox: Repository<Entity>;
  outbox: Repository<Entity>;
}
/** Legacy wire/transport implementation is infrastructure only; no old Store is opened. */
export function communicationPersistence(
  repositories: CommunicationRepositories,
  uow: UnitOfWork,
): DurableStore {
  function repository(collection: string): Repository<Entity> {
    const key = collectionMap[collection as keyof typeof collectionMap];
    if (!key) throw new Error('Communication adapter cannot access another domain');
    return repositories[key];
  }
  return {
    get<T>(collection: string, id: string) {
      return repository(collection).get(id) as T | undefined;
    },
    list<T>(collection: string) {
      return repository(collection).list() as T[];
    },
    put<T>(collection: string, id: string, value: T) {
      repository(collection).save({ ...value, id } as Entity);
    },
    delete(collection: string, id: string) {
      repository(collection).delete(id);
    },
    transaction<T>(fn: () => T) {
      return uow.run(fn);
    },
  };
}
