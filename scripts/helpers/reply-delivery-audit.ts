import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { TaskService } from '../../src/kernel/tasks/index.js';
import type { ArtifactRef } from '../../src/kernel/shared/ports.js';

export interface AuditedReply {
  replyId: string;
  assignmentId: string;
  text: string;
  deliveryState: string;
  reportId: string;
  deliveryOperationId: string;
  artifacts: Array<ArtifactRef & { httpStatus: number; downloadedHash: string; text: string }>;
}

/** Test-only: compare each owner-visible reply with T, then download only its own canonical attachments. */
export async function auditReplyDeliveries(input: {
  taskId: string;
  baseUrl: string;
  token: string;
  tasks: Pick<TaskService, 'committedResultDelivery'>;
}): Promise<AuditedReply[]> {
  const headers = { authorization: 'Bearer ' + input.token };
  const response = await fetch(input.baseUrl + '/v1/tasks/' + encodeURIComponent(input.taskId), {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200, 'Actual owner Task endpoint must be readable');
  const view = (await response.json()) as {
    deliveredResults: Array<{
      replyId?: string;
      assignmentId: string;
      text: string;
      deliveryState: string;
      artifacts: ArtifactRef[];
    }>;
  };
  assert(Array.isArray(view.deliveredResults), 'Owner endpoint must expose individual replies');
  const replies: AuditedReply[] = [];
  for (const reply of view.deliveredResults) {
    const replyId = reply.replyId;
    assert(
      typeof replyId === 'string' && replyId.trim(),
      'Native reply identity is required for per-answer evidence',
    );
    const canonical = input.tasks.committedResultDelivery(input.taskId, reply.assignmentId, replyId);
    assert(canonical, 'Each owner reply needs its own committed canonical result');
    assert.equal(canonical.result.replyId, reply.replyId);
    assert.equal(canonical.result.assignmentId, reply.assignmentId);
    assert.equal(canonical.result.text, reply.text);
    assert.deepEqual(
      reply.artifacts,
      canonical.result.artifacts,
      'Attachments must belong to this reply, not to the whole Task',
    );
    const artifacts: AuditedReply['artifacts'] = [];
    for (const artifact of canonical.result.artifacts) {
      assert.equal(artifact.taskId, input.taskId);
      const download = await fetch(input.baseUrl + '/v1/artifacts/' + encodeURIComponent(artifact.id), {
        headers,
        signal: AbortSignal.timeout(15000),
      });
      const text = await download.text();
      const downloadedHash = createHash('sha256').update(text).digest('hex');
      assert.equal(download.status, 200, 'Canonical reply attachment must actually download');
      assert.equal(
        downloadedHash,
        artifact.contentHash,
        'Downloaded bytes must match the canonical reply artifact',
      );
      artifacts.push({ ...artifact, httpStatus: download.status, downloadedHash, text });
    }
    replies.push({
      replyId,
      assignmentId: reply.assignmentId,
      text: reply.text,
      deliveryState: reply.deliveryState,
      reportId: canonical.reportId,
      deliveryOperationId: canonical.deliveryOperationId,
      artifacts,
    });
  }
  return replies;
}

export const replyContents = (reply: AuditedReply): string[] => [
  reply.text,
  ...reply.artifacts.map((artifact) => artifact.text),
];
