/** Flatten the optional execution evidence in an Assignment-based snapshot. */
export function assignmentExecutions<T = any>(view: { assignments: Array<{ execution?: T }> }): T[] {
  return view.assignments.flatMap((assignment) => (assignment.execution ? [assignment.execution] : []));
}
