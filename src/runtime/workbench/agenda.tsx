import { useState } from 'react';
import type { WorkAgendaFlow } from '../flows/work-agenda.js';
import { localId, request } from './api.js';
import { taskStatus } from './models.js';
import { Command, Field, Group, Row, SettingsForm, dateLabel, formText, pathId } from './settings-ui.js';

type AgendaView = ReturnType<WorkAgendaFlow['view']>;
type Goal = AgendaView['goals'][number];
type Inbox = ReturnType<WorkAgendaFlow['inbox']>;
const kinds = {
  prepare: '私人草稿',
  suggest: '建议',
  wait: '等待',
  start_task: '派工',
  add_input: '补充',
  notify: '通知',
  ask: '提问',
  complete: '达成',
};
const states = { active: '进行中', proposed: '待采纳', completed: '已达成', cancelled: '已停止' };
const goalPath = (id: string) => '/v1/agenda/goals/' + pathId(id);
const feedback = (id: string, revision: number, kind: string, fields = {}) =>
  request(goalPath(id) + '/feedback', { body: { revision, kind, ...fields } });

function GoalForm({ goal, save }: { goal?: Goal; save: () => Promise<void> }) {
  const [createId, setCreateId] = useState(localId);
  return (
    <SettingsForm
      id={goal ? undefined : 'agenda-goal-form'}
      label={goal ? '保存修改' : '保存目标'}
      reset={!goal}
      submit={async (values) => {
        const due = formText(values, 'due');
        const files = formText(values, 'files').split(/\r?\n/).map(name => name.trim()).filter(Boolean);
        await request(goalPath(goal?.id ?? createId), {
          body: {
            title: formText(values, 'title'),
            success: formText(values, 'success'),
            ...(files.length || goal?.delivery?.files.length === 0 ? { delivery: { files } } : {}),
            kind: formText(values, 'kind'),
            allowWork: values.has('allowWork'),
            communication: formText(values, 'communication'),
            ...(due && { dueAt: new Date(due).toISOString() }),
            revision: goal?.revision,
            taskIds: goal?.taskIds,
          },
        });
        if (!goal) setCreateId(localId());
        await save();
      }}
    >
      <Field label="目标或承诺">
        <input name="title" required maxLength={500} defaultValue={goal?.title} />
      </Field>
      <Field label="怎样算办到">
        <textarea name="success" required maxLength={5000} defaultValue={goal?.success} />
      </Field>
      <Field label="必交附件名（选填，每行一个）">
        <textarea name="files" defaultValue={goal?.delivery?.files.join('\n')} />
      </Field>
      <Field label="类型">
        <select name="kind" defaultValue={goal?.kind}>
          <option value="goal">目标</option>
          <option value="commitment">承诺</option>
        </select>
      </Field>
      <Field label="期限（当地时间，可留空）">
        <input
          name="due"
          type="datetime-local"
          defaultValue={
            goal?.dueAt
              ? new Date(Date.parse(goal.dueAt) - new Date(goal.dueAt).getTimezoneOffset() * 60000)
                  .toISOString()
                  .slice(0, 16)
              : ''
          }
        />
      </Field>
      <Field label="沟通方式">
        <select name="communication" defaultValue={goal?.communication}>
          <option value="private">只在私人议程准备</option>
          <option value="digest">加入私人汇总</option>
          <option value="immediate">可在工作台通知或提问</option>
        </select>
      </Field>
      <label>
        <input type="checkbox" name="allowWork" defaultChecked={goal?.allowWork} /> 允许创建或续办任务
      </label>
    </SettingsForm>
  );
}

export function AgendaInbox({ items, reload }: { items: Inbox; reload: () => Promise<void> }) {
  if (!items.length) return null;
  return (
    <Group title="来自工作议程">
      {items.map(({ step, goalRevision }) => (
        <Row key={step.id} title={step.text} detail={dateLabel(step.at)}>
          {step.kind === 'ask' ? (
            <SettingsForm
              label="答复管家"
              submit={async (values) => {
                await feedback(step.goalId, goalRevision, 'answer', {
                  stepId: step.id,
                  text: formText(values, 'answer'),
                });
                await reload();
              }}
            >
              <Field label="我的答复">
                <input name="answer" required />
              </Field>
            </SettingsForm>
          ) : (
            <Command
              run={async () => {
                await request('/v1/agenda/notices/' + pathId(step.id) + '/read', { body: {} });
                await reload();
              }}
            >
              标记已读
            </Command>
          )}
        </Row>
      ))}
    </Group>
  );
}
export function AgendaPanel({ initial, reload }: { initial: AgendaView; reload: () => Promise<void> }) {
  const [otherPage, setOtherPage] = useState<AgendaView>();
  const view = otherPage ?? initial;
  const refresh = async () => {
    if (otherPage) setOtherPage(await request<AgendaView>('/v1/agenda?offset=' + otherPage.offset));
    await reload();
  };
  const page = async (offset: number) =>
    setOtherPage(offset ? await request<AgendaView>('/v1/agenda?offset=' + offset) : undefined);
  const { enabled, intervalMinutes, nextAt } = initial.settings;
  return (
    <Group title="工作议程">
      <p className="muted">{enabled ? '下次主动工作 · ' + dateLabel(nextAt) : '主动工作已暂停'}</p>
      <details>
        <summary>工作时段设置</summary>
        <SettingsForm
          label="保存时段"
          reset={false}
          submit={async (values) => {
            await request('/v1/agenda/settings', {
              body: { enabled: values.has('enabled'), intervalMinutes: Number(values.get('interval')) },
            });
            await refresh();
          }}
        >
          <label>
            <input type="checkbox" name="enabled" defaultChecked={enabled} /> 启用主动工作
          </label>
          <Field label="常规间隔（分钟）">
            <input
              name="interval"
              type="number"
              min={15}
              max={10080}
              defaultValue={intervalMinutes}
              required
            />
          </Field>
        </SettingsForm>
      </details>
      <details>
        <summary>添加目标或承诺</summary>
        <GoalForm save={refresh} />
      </details>
      {!!view.work.total && (
        <details>
          <summary>正在承办的工作 · {view.work.total}</summary>
          {view.work.items.map((task) => (
            <p key={task.id}>
              <a href={'/?task=' + pathId(task.id)}>{task.title}</a> · {taskStatus[task.status]}
            </p>
          ))}
        </details>
      )}
      {view.goals.map((goal) => (
        <details className="record" key={goal.id}>
          <summary>
            {goal.title} · {states[goal.status]}
          </summary>
          <p>{goal.success}</p>
          {goal.dueAt && <p className="muted">期限 · {dateLabel(goal.dueAt)}</p>}
          {goal.source.reason && <p>{goal.source.reason}</p>}
          {goal.linkedTaskIds.map((id) => (
            <p key={id}>
              <a href={'/?task=' + encodeURIComponent(id)}>查看承办任务</a>
            </p>
          ))}
          {goal.recentSteps.map((step) => (
            <div key={step.id}>
              <strong>{step.status === 'superseded' ? '未执行' : kinds[step.kind]}</strong>
              <p>{step.text}</p>
              <small>{step.reason}</small>
              <details>
                <summary>依据与完成条件</summary>
                <p>{step.expected}</p>
                {step.nextCheckAt && <p>下次检查 · {dateLabel(step.nextCheckAt)}</p>}
                {step.evidenceVersions.map((item) => (
                  <p key={item.ref}>
                    <code>{item.ref}</code> · {item.version.slice(0, 12) || '未核实'}
                  </p>
                ))}
              </details>
              {step.kind === 'suggest' &&
                step.status === 'applied' &&
                goal.status === 'active' &&
                !goal.feedback.some((entry) => entry.stepId === step.id) && (
                  <div className="actions">
                    {(['accept', 'reject'] as const).map((kind) => (
                      <Command
                        key={kind}
                        run={async () => {
                          await feedback(goal.id, goal.revision, kind, { stepId: step.id });
                          await refresh();
                        }}
                      >
                        {kind === 'accept' ? '采纳' : '拒绝'}
                      </Command>
                    ))}
                  </div>
                )}
            </div>
          ))}
          {goal.status === 'proposed' && (
            <Command
              run={async () => {
                await feedback(goal.id, goal.revision, 'accept');
                await refresh();
              }}
            >
              采纳目标
            </Command>
          )}
          {['active', 'proposed'].includes(goal.status) && (
            <>
              <details>
                <summary>修改目标</summary>
                <GoalForm key={goal.revision} goal={goal} save={refresh} />
              </details>
              <details>
                <summary>稍后跟进</summary>
                <SettingsForm
                  label="暂缓至指定时间"
                  submit={async (values) => {
                    await feedback(goal.id, goal.revision, 'later', {
                      until: new Date(formText(values, 'until')).toISOString(),
                    });
                    await refresh();
                  }}
                >
                  <Field label="下次跟进">
                    <input name="until" type="datetime-local" required />
                  </Field>
                </SettingsForm>
              </details>
              <Command
                run={async () => {
                  await feedback(goal.id, goal.revision, 'complete');
                  await refresh();
                }}
              >
                已达成
              </Command>
              <Command
                run={async () => {
                  await feedback(goal.id, goal.revision, 'cancel');
                  await refresh();
                }}
              >
                停止关注
              </Command>
            </>
          )}
        </details>
      ))}
      {(view.offset > 0 || view.offset + 30 < Math.max(view.total, view.work.total)) && (
        <div className="actions">
          <Command disabled={!view.offset} run={() => page(Math.max(0, view.offset - 30))}>
            上一页
          </Command>
          <Command
            disabled={view.offset + 30 >= Math.max(view.total, view.work.total)}
            run={() => page(view.offset + 30)}
          >
            下一页
          </Command>
        </div>
      )}
      {view.goals.some((goal) => goal.communication === 'digest' && goal.recentSteps.length) && (
        <details>
          <summary>私人汇总</summary>
          {view.goals
            .filter((goal) => goal.communication === 'digest')
            .map((goal) => (
              <section key={goal.id}>
                <strong>{goal.title}</strong>
                {goal.recentSteps
                  .filter((step) => step.status === 'applied')
                  .slice(-2)
                  .map((step) => (
                    <p key={step.id}>{step.text}</p>
                  ))}
              </section>
            ))}
        </details>
      )}
    </Group>
  );
}
