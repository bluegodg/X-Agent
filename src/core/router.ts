import type { Task } from './types.js';

export interface RoutingDecision {
  action: 'new' | 'attach' | 'ignore' | 'clarify';
  taskId?: string;
  reason: string;
  goal?: string;
}
export type Decide = (input: {
  text: string;
  tasks: Pick<Task, 'id' | 'goal' | 'status'>[];
  observation: boolean;
  context?: unknown;
}) => Promise<RoutingDecision>;

export class Router {
  constructor(private decide: Decide) {}
  async route(text: string, tasks: Task[], observation = false, context?: unknown): Promise<RoutingDecision> {
    const result = await this.decide({
      text,
      tasks: tasks.filter((t) => !['stopped', 'failed'].includes(t.status)).slice(-15),
      observation,
      context,
    });
    if (result.action === 'attach' && !tasks.some((t) => t.id === result.taskId))
      return { action: 'clarify', reason: 'Suggested task reference does not exist' };
    return result;
  }
}
