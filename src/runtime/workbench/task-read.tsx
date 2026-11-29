import { useEffect, useSyncExternalStore } from 'react';
import type { Identity } from '../../kernel/shared/ports.js';
import type { Task } from '../../kernel/tasks/types.js';

const readEvent = 'x-agent:task-completion-read';
const temporaryReads = new Map<string, string>();

function storageKey(identity: Identity, taskId: string) {
  return 'x-agent:completion:' + JSON.stringify([identity.agentId, identity.ownerId, taskId]);
}

export function completionVersion(task: Task) {
  return task.completedAt ?? task.acceptedAt ?? String(task.assignmentEpoch);
}

function readVersion(key: string) {
  if (temporaryReads.has(key)) return temporaryReads.get(key);
  try { return localStorage.getItem(key) ?? undefined; }
  catch { return undefined; }
}

function subscribe(notify: () => void) {
  window.addEventListener('storage', notify);
  window.addEventListener(readEvent, notify);
  return () => {
    window.removeEventListener('storage', notify);
    window.removeEventListener(readEvent, notify);
  };
}

export function UnreadCompletion({ identity, task }: { identity: Identity; task: Task }) {
  const key = storageKey(identity, task.id);
  const seen = useSyncExternalStore(subscribe, () => readVersion(key));
  return seen === completionVersion(task) ? null :
    <i className="task-dot" role="img" aria-label="已完成，未读" title="已完成，未读" />;
}

export function useMarkCompletionRead(identity?: Identity, task?: Task) {
  const key = identity && task && storageKey(identity, task.id);
  const version = task?.status === 'completed' ? completionVersion(task) : undefined;
  useEffect(() => {
    if (!key || !version) return;
    const markVisible = () => {
      if (document.visibilityState !== 'visible' || readVersion(key) === version) return;
      try { localStorage.setItem(key, version); temporaryReads.delete(key); }
      catch { temporaryReads.set(key, version); }
      window.dispatchEvent(new Event(readEvent));
    };
    markVisible();
    document.addEventListener('visibilitychange', markVisible);
    return () => document.removeEventListener('visibilitychange', markVisible);
  }, [key, version]);
}
