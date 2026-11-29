/** T's public lifecycle rule. Ordinary work input never acts as an implicit resume. */
export function canAcceptWorkInput(task: { readonly status: string }): boolean {
  return task.status !== 'cancel_requested' && task.status !== 'cancelled';
}
