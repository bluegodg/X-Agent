import { clientCore } from './client-core.js';
import { clientWork } from './client-work.js';
import { clientPages } from './client-pages.js';
import { clientFeedback } from './client-feedback.js';
import { clientWorkers } from './client-workers.js';
import { clientAccount } from './client-account.js';
import { clientSettings } from './client-settings.js';

const events = String.raw`
wireWorkerPresets();
wireWorkspaces();
wireOwnerAccount();
wireSettingsNavigation();
$('#task-normal-view').addEventListener('click', resetTaskPerspective);
$('#task-worker-view').addEventListener('click', openTaskTranscript);
function form(selector, handler) {
  $(selector).addEventListener('submit', (event) => {
    event.preventDefault();
    const root = event.currentTarget;
    const values = Object.fromEntries(new FormData(root));
    void action(async () => {
      await handler(values);
      root.reset();
    });
  });
}
$('#dialog-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  if (!form.reportValidity()) return;
  const values = Object.fromEntries(new FormData(form));
  for (const checkbox of $$('input[type=checkbox]', form)) values[checkbox.name] = checkbox.checked;
  finishDialog(values);
});
$('#dialog-close').addEventListener('click', () => finishDialog(undefined));
$('#dialog-cancel').addEventListener('click', () => finishDialog(undefined));
$('#action-dialog').addEventListener('cancel', () => {
  const resolve = dialogResolve;
  dialogResolve = undefined;
  if (resolve) resolve(undefined);
});
$('#login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  await submitOwnerPassword();
});
$('#login-retry').addEventListener('click', enterWorkbench);
$('#logout').addEventListener('click', logoutOwner);
$('#refresh').addEventListener('click', () => refresh());
$('#task-filter').addEventListener('change', taskList);
$('#task-search').addEventListener('input', taskList);
$('#new-task').addEventListener('click', () => newTask(true));
$('#clear-task-context').addEventListener('click', () => newTask(false));
$('#worker-harness').addEventListener('change', () => {
  $('#worker-profile').value = '';
  $('#worker-node').value = '';
  renderHarnessSelection();
});
$('#worker-profile').addEventListener('change', () => { $('#worker-node').value = ''; renderHarnessSelection(); });
$('#worker-node').addEventListener('change', renderHarnessSelection);
$('#menu-toggle').addEventListener('click', () => document.body.classList.toggle('sidebar-open'));
$('#sidebar-scrim').addEventListener('click', () => document.body.classList.remove('sidebar-open'));
$('#inbox-toggle').addEventListener('click', () => setDrawer('inbox', $('#inbox-panel').hidden));
$('#inbox-close').addEventListener('click', () => setDrawer('inbox', false));
$('#inspector-toggle').addEventListener('click', () => setDrawer('inspector', $('#task-inspector').hidden));
for (const tab of $$('nav button[data-view]')) tab.addEventListener('click', () => setView(tab.dataset.view));
for (const shortcut of $$('[data-view-target]'))
  shortcut.addEventListener('click', () => setView(shortcut.dataset.viewTarget));
for (const suggestion of $$('[data-suggestion]'))
  suggestion.addEventListener('click', () => {
    $('#message-text').value = suggestion.dataset.suggestion;
    $('#message-text').focus();
  });
document.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    if (!$('#workspace').hidden) newTask(false);
  }
  if (event.key === 'Escape') {
    document.body.classList.remove('sidebar-open');
    if (!$('#action-dialog').open) {
      setDrawer('inbox', false);
      setDrawer('inspector', false);
    }
  }
});
$('#message-text').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!busy && event.currentTarget.value.trim()) $('#message-form').requestSubmit();
  }
});
$('#message-text').addEventListener('input', (event) => {
  const field = event.currentTarget;
  field.style.height = 'auto';
  field.style.height = Math.min(field.scrollHeight, 180) + 'px';
});
$('#message-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  const form = event.currentTarget;
  const text = form.elements.namedItem('text').value.trim();
  const taskId = form.elements.namedItem('taskId').value;
  if (!text) return;
  const sourceId = crypto.randomUUID();
  const isCurrentSubmission = submissionContext();
  let result, directTask = false;
  const saved = await action(
    async () => {
      const submission = newTaskSubmission(text, sourceId, taskId);
      directTask = submission.path === '/v1/tasks';
      result = await api(submission.path, submission.body);
      if (!taskId && isCurrentSubmission()) {
        pendingSourceId = sourceId;
        pendingSourceIds = [...new Set([...pendingSourceIds, sourceId])];
        pendingInformation = result?.information || {
          sourceId, text, threadId: submission.body.threadId, actorId: state.identity?.ownerId,
          createdAt: new Date().toISOString(), status: 'received',
        };
        rememberConversation();
      }
    },
    taskId ? '补充已提交' : '已交给 X-Agent',
    isCurrentSubmission,
  );
  if (saved && isCurrentSubmission()) {
    if (form.elements.namedItem('text').value.trim() === text) {
      form.elements.namedItem('text').value = '';
      form.elements.namedItem('text').style.height = 'auto';
    }
    const info = result?.information;
    const accepted = (directTask ? result?.id : info?.taskId) || ownerInformation(sourceId)?.taskId;
    if (accepted && !taskId && selectedView === 'work') await showTask(accepted, false);
    else if (!taskId && !currentTask) {
      renderPendingInformation();
    }
    if (
      list(state.decisions).some((d) => d.status === 'pending') ||
      list(state.clarifications).some((c) => c.state === 'pending')
    )
      setDrawer('inbox', true);
  }
});
form('#learn-form', (values) =>
  api('/v1/memory', {
    key: values.key,
    text: values.text,
    ...(values.subjectId ? { subjectId: values.subjectId } : {}),
  }),
);
form('#recall-form', async (values) => {
  const result = await api('/v1/memory/recall', { query: values.query });
  const root = $('#recall-result');
  root.replaceChildren();
  const found = Array.isArray(result) ? result : list(result?.items || result?.fragments);
  if (found.length) {
    for (const fact of found)
      root.append(item(fact.key || '记忆片段', fact.text || fact.value || pretty(fact)));
  } else root.append(element('p', '没有找到匹配的有效记忆。', 'empty'));
});
const clean = (values) => Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
form('#peer-form', (values) => api('/v1/peers', clean(values)));
form('#node-form', (values) =>
  api('/v1/nodes', {
    ...values,
    roles: values.roles.split(','),
    resources: values.resources
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
    harnesses: values.harnesses
      .split(',')
      .map((v) => v.trim())
      .filter(Boolean),
  }),
);
form('#observe-form', (values) =>
  api('/v1/observations', {
    kind: values.kind,
    resource: values.resource,
    intervalMs: Number(values.seconds) * 1000,
    instruction: values.instruction,
    enabled: true,
  }),
);
form('#policy-form', (values) => api('/v1/policies', values));
$('#rebuild-memory').addEventListener('click', () =>
  action(() => api('/v1/memory/rebuild', {}), '已提交重建请求'),
);
void enterWorkbench();
setInterval(() => {
  if (ownerSession && !busy && !document.hidden && !$('#action-dialog').open)
    refresh();
}, 5000);
`;

export const dashboardScript = clientCore + clientWork + clientPages + clientFeedback + clientWorkers + clientAccount + clientSettings + events;
