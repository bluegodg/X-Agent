import { describe, expect, it } from 'vitest';
import { RuntimeTaskHistoryReader } from '../../src/runtime/flows/task-history.js';
import { qqGroupLocationId } from '../../src/runtime/shared/qq-group.js';
import type { Information } from '../../src/kernel/information/index.js';
import type { Principal } from '../../src/kernel/shared/ports.js';
import type { DecisionRequest, Task, TaskInput, TaskReportRecord } from '../../src/kernel/tasks/index.js';

const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const peer: Principal = { id: 'peer', kind: 'human', verified: true };
const at = '2026-11-13T08:00:00Z';
function message(id: string, actorId: string, text: string, taskId?: string): Information {
  return {
    id,
    actorId,
    principal: actorId === owner.id ? owner : { ...peer, id: actorId },
    sourceId: id,
    sourceRef: { id, actorId, kind: 'message', occurredAt: at },
    threadId: `thread-${actorId}`,
    text,
    kind: 'message',
    location: { kind: 'direct', id: actorId, audienceIds: [actorId], targetIds: [] },
    correlationIds: [],
    resourceRefs: [],
    followup: false,
    status: taskId ? 'bound' : 'received',
    taskId,
    createdAt: at,
  };
}
function fixture() {
  let sequence = 0;
  const task: Task = {
    id: 'task',
    revision: 3,
    requesterId: 'owner',
    ownerId: 'owner',
    workerId: 'worker',
    threadId: 'original-thread',
    goal: 'hidden-canonical-secret',
    status: 'running',
    criteria: [],
    criteriaRevision: 1,
    authorization: {
      id: 'grant',
      revision: 1,
      actorId: 'owner',
      readScopes: [],
      writeScopes: [],
      allowedPeers: ['peer'],
      allowedAudience: [],
      allowExternal: false,
      allowMemory: false,
      allowRetention: false,
      allowedNodes: ['host'],
    },
    assignmentEpoch: 1,
    repairCount: 0,
    preferredHarness: 'pi',
    confirmedProgress: [],
    createdAt: at,
    updatedAt: at,
  };
  const information = [
    message('original', 'owner', 'Owner private original request', task.id),
    message('peer-input', 'peer', 'The public financial question', task.id),
  ];
  const inputs: TaskInput[] = information.map((info) => ({
    id: `input-${info.id}`,
    taskId: task.id,
    informationId: info.id,
    actorId: info.actorId,
    text: info.text,
    createdAt: at,
  }));
  const decisions: DecisionRequest[] = [
    {
      id: 'owner-question',
      taskId: task.id,
      kind: 'needs_decision',
      recipientId: 'owner',
      status: 'pending',
      question: 'Private deployment decision',
      createdAt: at,
    },
  ];
  const reports: TaskReportRecord[] = [
    {
      id: 'report',
      taskId: task.id,
      assignmentId: 'assignment',
      kind: 'result',
      payload: { text: 'Internal Worker findings', nativeSession: 'must-not-appear' },
      createdAt: at,
      stale: false,
    },
  ];
  const routes = [
    {
      id: 'route',
      taskId: task.id,
      informationId: 'original',
      role: 'work' as const,
      state: 'returned',
      reason: 'Internal route reason',
      createdAt: at,
      handback: { reason: 'Different requested work' },
    },
  ];
  const reader = new RuntimeTaskHistoryReader({
    tasks: {
      list: () => [task],
      get: () => task,
      inputs: () => inputs,
      decisions: () => decisions,
      reportRecords: () => reports,
    },
    information: { list: () => information, routingHistory: () => routes },
    activity: () => [{ id: 'native-activity', kind: 'activity', at, text: 'private native output' }],
    identity: { ownerId: 'owner', agentId: 'agent' },
    clock: { now: () => at },
    ids: { next: () => `history-${++sequence}` },
  });
  return { reader, task, information, inputs, reports, decisions };
}

describe('R business-history visibility and bounded reading', () => {
  it('exposes native activity only to an explicit private owner history read', async () => {
    const { reader } = fixture();
    const current = message('owner-query', owner.id, 'Check progress');
    const access = { principal: owner, information: current, taskId: 'task' };
    expect((await reader.readHistory({ ...access, section: 'activity' })).entries[0]?.text).toBe(
      'private native output',
    );
    expect((await reader.readHistory(access)).entries.some((entry) => entry.kind === 'activity')).toBe(false);
    current.location = { kind: 'group', id: 'group', audienceIds: [owner.id, peer.id], targetIds: ['agent'] };
    expect((await reader.readHistory({ ...access, section: 'activity' })).entries).toEqual([]);
  });

  it('lets the owner find prior Tasks and read business sections with actual reference hashes', async () => {
    const f = fixture();
    const access = { principal: owner, information: message('current', 'owner', 'Find my prior work') };
    const found = await f.reader.query({ ...access, query: 'hidden-canonical-secret' });
    expect(found.tasks.map((task) => task.id)).toEqual(['task']);
    const history = await f.reader.readHistory({ ...access, taskId: 'task' });
    expect(history.originalRequest?.text).toBe('Owner private original request');
    expect(history.entries.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['request', 'input', 'report', 'decision', 'routing']),
    );
    expect(JSON.stringify(history)).not.toContain('must-not-appear');
    expect(history.reference).toMatchObject({
      operation: 'read',
      taskIds: ['task'],
      section: 'overview',
      taskRevisions: [{ taskId: 'task', revision: 3 }],
    });
    expect(history.reference.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('makes an unsubmitted Worker reply available to private owner coordination only', async () => {
    const f = fixture();
    const draft = 'Unsubmitted draft for internal coordination';
    f.task.status = 'idle';
    f.reports.push({ ...f.reports[0]!, id: 'idle-report', kind: 'idle', payload: { text: draft } });
    const current = message('current', owner.id, 'Show work history');
    const ownerAccess = { principal: owner, information: current, taskId: f.task.id };
    expect((await f.reader.readHistory(ownerAccess)).entries).toContainEqual(
      expect.objectContaining({ id: 'idle-report', text: expect.stringContaining(draft) }),
    );
    current.location = {
      kind: 'group',
      id: 'group',
      audienceIds: ['owner', 'peer', 'agent'],
      targetIds: ['agent'],
    };
    expect(JSON.stringify(await f.reader.readHistory(ownerAccess))).not.toContain(draft);
    const directPeer = {
      principal: peer,
      information: message('peer-query', peer.id, 'Find work history'),
      taskId: f.task.id,
    };
    expect(JSON.stringify(await f.reader.readHistory(directPeer))).not.toContain(draft);
  });

  it('does not interpret allowedInputPeers as permission to private history or hidden-goal search', async () => {
    const f = fixture();
    const access = { principal: peer, information: message('current', 'peer', 'Find my question') };
    expect((await f.reader.query({ ...access, query: 'hidden-canonical-secret' })).tasks).toEqual([]);
    expect((await f.reader.query({ ...access, query: 'Owner private' })).tasks).toEqual([]);
    const found = await f.reader.query({ ...access, query: 'financial' });
    expect(found.tasks[0]?.goal).toBe('The public financial question');
    expect(found.tasks[0]?.allowedInputPeers).toEqual([]);
    expect(found.attachableTaskIds).toEqual(['task']);
    const history = await f.reader.readHistory({ ...access, taskId: 'task' });
    expect(history.entries).toHaveLength(1);
    expect(history.originalRequest?.text).toBe('The public financial question');
    expect(JSON.stringify(history)).not.toContain('Private deployment');
    expect(JSON.stringify(history)).not.toContain('Internal Worker');
    f.information.splice(1);
    await expect(f.reader.readHistory({ ...access, taskId: 'task' })).rejects.toThrow('unavailable');
  });

  it('keeps group reads inside the exact historical topic and audience, excluding private replies', async () => {
    const f = fixture();
    const current = message('current', 'peer', 'Group question');
    current.location = {
      kind: 'group',
      id: 'group',
      topicId: 'topic',
      audienceIds: ['peer', 'owner', 'agent'],
      targetIds: ['agent'],
    };
    f.information.push({
      ...message('group-input', 'other', 'Shared group background', 'task'),
      location: structuredClone(current.location),
    });
    const access = { principal: peer, information: current };
    const history = await f.reader.readHistory({ ...access, taskId: 'task' });
    expect(history.originalRequest?.text).toBe('Shared group background');
    expect(JSON.stringify(history)).not.toContain('financial question');
    current.location.audienceIds.push('new-audience');
    await expect(f.reader.readHistory({ ...access, taskId: 'task' })).rejects.toThrow('unavailable');
  });

  it('excludes returned Tasks from attachment while allowing scoped readonly history', async () => {
    const f = fixture();
    const current = { ...message('current', 'owner', 'Reroute'), excludedTaskIds: ['task'] };
    expect((await f.reader.query({ query: '', principal: owner, information: current })).tasks).toEqual([]);
    const history = await f.reader.readHistory({ taskId: 'task', principal: owner, information: current });
    expect(history.attachable).toBe(false);
    expect(
      history.entries.some(
        (entry) => entry.kind === 'routing' && entry.text.includes('Different requested work'),
      ),
    ).toBe(true);
  });

  it('separates a visible group reference from input permission', async () => {
    const f = fixture();
    f.task.authorization.allowedPeers = [];
    const current = message('current', 'peer', 'Shared context');
    current.location = { kind: 'group', id: 'group', audienceIds: ['owner', 'peer'], targetIds: [] };
    f.information.push({
      ...message('shared', 'owner', 'Shared context', 'task'),
      location: structuredClone(current.location),
    });
    const access = { principal: peer, information: current };
    const query = await f.reader.query({ ...access, query: 'Shared' });
    expect(query.tasks).toHaveLength(1);
    expect(query.attachableTaskIds).toEqual([]);
    expect((await f.reader.readHistory({ ...access, taskId: 'task' })).attachable).toBe(false);
  });

  it('keeps QQ group work and private work separate even for the same sender or an explicit task ID', async () => {
    const f = fixture();
    const groupLocation = (groupId: string): Information['location'] => ({
      id: qqGroupLocationId('900', groupId),
      kind: 'group',
      audienceIds: [qqGroupLocationId('900', groupId), peer.id, 'agent'],
      targetIds: ['agent'],
    });
    const current = message('current', peer.id, '接着刚才的事情');
    const access = { principal: peer, information: current };
    const read = () => f.reader.readHistory({ ...access, taskId: f.task.id });
    const search = () => f.reader.query({ ...access, query: '' });
    f.task.requesterId = peer.id;
    f.information[0] = { ...message('original', peer.id, '读书群的公开请求', f.task.id), location: groupLocation('101') };

    // 历史记录中即便关联过同一人的一条私聊或别群材料，也不能因此复用该群的 Worker。
    expect((await search()).attachableTaskIds).toEqual([]);
    await expect(read()).rejects.toThrow('unavailable');
    current.location = groupLocation('202');
    f.information[1]!.location = groupLocation('202');
    expect((await search()).tasks).toEqual([]);
    await expect(read()).rejects.toThrow('unavailable');

    current.location = groupLocation('101');
    expect((await search()).attachableTaskIds).toEqual([f.task.id]);
    const sameGroup = await read();
    expect(sameGroup.originalRequest?.text).toBe('读书群的公开请求');
    expect(JSON.stringify(sameGroup)).not.toContain('financial question');

    // 私聊里创建的任务也不会因为另有一条本群材料就出现在本群 Router 的候选中。
    f.information[0]!.location = message('private', peer.id, '').location;
    f.information[1]!.location = groupLocation('101');
    expect((await search()).tasks).toEqual([]);
    await expect(read()).rejects.toThrow('unavailable');
  });

  it.each(['cancelled', 'cancel_requested'] as const)(
    'keeps %s business history visible while rejecting it as a new work destination',
    async (status) => {
      const f = fixture();
      f.task.status = status;
      for (const principal of [owner, peer]) {
        const access = {
          principal,
          information: message(`current-${principal.id}`, principal.id, 'Read the previous report'),
        };
        const found = await f.reader.query({ ...access, query: '' });
        expect(found.tasks).toHaveLength(1);
        expect(found.tasks[0]?.status).toBe(status);
        expect(found.attachableTaskIds).toEqual([]);
        const history = await f.reader.readHistory({ ...access, taskId: f.task.id });
        expect(history.attachable).toBe(false);
        expect(history.originalRequest?.text).toBe(
          principal.id === owner.id ? 'Owner private original request' : 'The public financial question',
        );
        if (principal.id === peer.id) {
          expect(JSON.stringify(history)).not.toContain('hidden-canonical-secret');
          expect(JSON.stringify(history)).not.toContain('Internal Worker findings');
        }
      }
      expect(f.task.status).toBe(status);
    },
  );

  it.each(['completed', 'failed', 'transferred'] as const)(
    'retains authorized continuation of ordinary %s work',
    async (status) => {
      const f = fixture();
      f.task.status = status;
      const access = { principal: owner, information: message('current', owner.id, 'Continue this report') };
      const found = await f.reader.query({ ...access, query: '' });
      expect(found.tasks[0]?.status).toBe(status);
      expect(found.attachableTaskIds).toEqual([f.task.id]);
      expect((await f.reader.readHistory({ ...access, taskId: f.task.id })).attachable).toBe(true);
      expect(f.task.status).toBe(status);
    },
  );

  it('withdraws attachment eligibility after cancellation without removing the historical record', async () => {
    const f = fixture();
    const access = { principal: owner, information: message('current', owner.id, 'Continue this report') };
    expect((await f.reader.query({ ...access, query: '' })).attachableTaskIds).toEqual([f.task.id]);
    f.task.status = 'cancel_requested';
    expect((await f.reader.readHistory({ ...access, taskId: f.task.id })).attachable).toBe(false);
    f.task.status = 'cancelled';
    const stopped = await f.reader.query({ ...access, query: '' });
    expect(stopped.tasks.map((task) => task.id)).toEqual([f.task.id]);
    expect(stopped.attachableTaskIds).toEqual([]);
  });

  it('validates original caller identity and supports bounded pagination without native transcripts', async () => {
    const f = fixture();
    const current = message('current', 'owner', 'History');
    await expect(f.reader.query({ query: '', principal: peer, information: current })).rejects.toThrow(
      'original verified caller',
    );
    await expect(
      f.reader.readHistory({ taskId: 'task', principal: owner, information: current, limit: 51 }),
    ).rejects.toThrow('pagination');
    const page = await f.reader.readHistory({
      taskId: 'task',
      principal: owner,
      information: current,
      section: 'inputs',
      limit: 1,
      offset: 1,
    });
    expect(page).toMatchObject({ offset: 1, limit: 1, total: 2, section: 'inputs' });
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]?.kind).toBe('input');
  });
});
