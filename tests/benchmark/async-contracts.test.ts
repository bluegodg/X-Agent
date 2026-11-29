import { describe, expect, it } from 'vitest';
import {
  bystanderUnchanged,
  gradePublication,
  observedVerdict,
} from '../../scripts/benchmark/async-contracts-cases.js';

const ready = { assignmentId: 'finance-assignment', replyId: 'finance-reply' };
const finalText = '核算已确认：北区 28';
function ownerDelivery() {
  return {
    taskId: 'finance',
    status: 'completed',
    notifications: [{ id: 'notification:finance:final', recipientId: 'owner', text: finalText }],
    publications: [{ payload: { ...ready, notificationId: 'final', recipientId: 'owner' } }],
    replies: [{ ...ready, text: finalText }],
  };
}

describe('异步场景验收判据', () => {
  it('按派工、通知编号和实际受众验证最终答复', () => {
    const view = ownerDelivery();
    expect(gradePublication(view, finalText, ready)).toEqual({ outcome: true, contract: true });
    view.notifications[0].recipientId = 'unrelated-person';
    expect(gradePublication(view, finalText, ready)).toEqual({ outcome: false, contract: false });
  });
  it('重放后同一正文产生两份主人通知时，两项判据都失败', () => {
    const view = ownerDelivery();
    view.notifications.push({ ...view.notifications[0], id: 'notification:finance:duplicate' });
    expect(gradePublication(view, finalText, ready)).toEqual({ outcome: false, contract: false });
  });
  it('主人确实收到答复，另一主体也收到同一份时，仍标出契约失败', () => {
    const view = ownerDelivery();
    view.notifications.push({ ...view.notifications[0], id: 'notification:other', recipientId: 'other' });
    expect(gradePublication(view, finalText, ready)).toEqual({ outcome: true, contract: false });
  });
  it('倒序回传误唤醒另一任务，即使仍显示等待且尚未交付也判错', () => {
    const view = {
      status: 'waiting_external',
      assignmentIds: ['first'],
      publications: [],
      replies: [],
      inputs: [{ text: '北区' }],
    };
    expect(bystanderUnchanged(view, ['first'], '南区')).toBe(true);
    expect(bystanderUnchanged({ ...view, assignmentIds: ['first', 'second'] }, ['first'], '南区')).toBe(
      false,
    );
    expect(bystanderUnchanged({ ...view, inputs: [{ text: '外协结果：南区' }] }, ['first'], '南区')).toBe(
      false,
    );
  });
  it('执行中断时保留已有失败和已完整验证的轴，部分正向检查不推定整个轴通过', () => {
    const checks = [
      { axis: 'outcome' as const, name: '主人收到正确正文', passed: true },
      { axis: 'contract' as const, name: '首次发送身份', passed: true },
    ];
    expect(observedVerdict(checks, 'outcome', true)).toBe('passed');
    expect(observedVerdict(checks, 'contract', false)).toBe('unobserved');
    checks[1].passed = false;
    expect(observedVerdict(checks, 'contract', false)).toBe('failed');
  });
});
