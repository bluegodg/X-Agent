import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { auditReplyDeliveries, replyContents } from '../../scripts/helpers/reply-delivery-audit.js';
import type { TaskService, TaskResult } from '../../src/kernel/tasks/index.js';
import type { ArtifactRef } from '../../src/kernel/shared/ports.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0))
    await new Promise<void>((done, fail) => server.close((error) => (error ? fail(error) : done())));
});

async function fixture() {
  const english = 'Project meeting notice\nAgenda: progress, risk, next week.';
  const artifact: ArtifactRef = {
    id: 'english-file',
    taskId: 'task',
    assignmentId: 'run',
    name: 'outputs/english.md',
    mediaType: 'text/plain',
    contentHash: createHash('sha256').update(english).digest('hex'),
    bytes: Buffer.byteLength(english),
    location: 'unused-by-http-audit',
  };
  const result = (replyId: string, text: string, artifacts: ArtifactRef[]): TaskResult => ({
    replyId,
    assignmentId: 'assignment',
    text,
    artifacts,
    evidenceRefs: [],
  });
  const first = result('first', '项目例会通知：各位明天参加会议。', []);
  const second = result('second', '英文版已保存，请下载附件。', [artifact]);
  const canonical = new Map([
    ['first', first],
    ['second', second],
  ]);
  const visible = {
    deliveredResults: [first, second].map((reply) => ({ ...reply, deliveryState: 'acknowledged' })),
  };
  let fileBody = english;
  let downloads = 0;
  const server = createServer((request, response) => {
    if (request.headers.authorization !== 'Bearer isolated-audit-test') {
      response.writeHead(401);
      response.end();
      return;
    }
    response.writeHead(200, {
      'content-type': request.url?.startsWith('/v1/tasks/') ? 'application/json' : 'text/plain',
    });
    if (request.url?.startsWith('/v1/tasks/')) response.end(JSON.stringify(visible));
    else {
      downloads++;
      response.end(fileBody);
    }
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected isolated socket');
  const tasks: Pick<TaskService, 'committedResultDelivery'> = {
    committedResultDelivery: (_taskId, _assignmentId, replyId) => {
      const current = replyId ? canonical.get(replyId) : undefined;
      return current
        ? {
            result: current,
            reportId: 'report-' + replyId,
            deliveryOperationId: 'delivery-' + replyId,
            createdAt: '2026-11-16T00:00:00Z',
          }
        : undefined;
    },
  };
  return {
    input: {
      taskId: 'task',
      baseUrl: 'http://127.0.0.1:' + address.port,
      token: 'isolated-audit-test',
      tasks,
    },
    visible,
    artifact,
    english,
    downloads: () => downloads,
    corrupt: () => {
      fileBody = 'Different bytes';
    },
  };
}

describe('per-reply real HTTP verification helper', () => {
  it('accepts a real matching reply attachment without requiring its prose inline', async () => {
    const f = await fixture();
    const replies = await auditReplyDeliveries(f.input);
    expect(replies.map((reply) => reply.replyId)).toEqual(['first', 'second']);
    expect(replies[0]!.artifacts).toEqual([]);
    expect(replies[1]!.artifacts[0]).toMatchObject({
      httpStatus: 200,
      downloadedHash: f.artifact.contentHash,
      text: f.english,
    });
    expect(replyContents(replies[1]!)).toContain(f.english);
    expect(f.downloads()).toBe(1);
  });

  it('rejects an unrelated Task-global artifact grafted onto a different reply', async () => {
    const f = await fixture();
    f.visible.deliveredResults[0]!.artifacts = [f.artifact];
    await expect(auditReplyDeliveries(f.input)).rejects.toThrow('Attachments must belong');
    expect(f.downloads()).toBe(0);
  });

  it('rejects a successful HTTP response whose bytes no longer match the canonical artifact', async () => {
    const f = await fixture();
    f.corrupt();
    await expect(auditReplyDeliveries(f.input)).rejects.toThrow('Downloaded bytes');
  });
});
