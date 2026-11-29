import { randomUUID } from 'node:crypto';
import type { Clock, IdGenerator } from '../../kernel/shared/ports.js';
export const systemClock: Clock = { now: () => new Date().toISOString() };
export const systemIds: IdGenerator = { next: () => randomUUID() };
