export const clientWorkers = String.raw`
let editingPreset;
function presetField(name) { return $('#preset-form').elements.namedItem(name); }
function presetNodes(harness) {
  return selectableWorkerNodes(harness).filter(node => {
    const entry = list(node.workerCatalog).find(agent => agent.harness === harness);
    return !entry || entry.enabled && ['ready', 'installed'].includes(entry.status);
  });
}
function renderPresetFields() {
  const field = presetField;
  updateWorkerOptions(field('harness'), supportedWorkerHarnesses.map(harness =>
    ({value:harness,label:workerHarnessLabel(harness),disabled:!presetNodes(harness).length})), '选择 Agent');
  const harness = field('harness').value;
  $('#preset-codex-permissions').hidden = harness !== 'codex';
  const nodes = presetNodes(harness);
  const profileIds = new Set(nodes.flatMap(node => workerProfileDescriptors(node, harness).map(profile => profile.id)));
  updateWorkerOptions(field('profile'), [...profileIds].map(id => ({ value:id, label:id })), '选择部署配置');
  const profileId = field('profile').value;
  const qualified = nodes.filter(node => workerProfileDescriptors(node, harness).some(profile => profile.id === profileId));
  updateWorkerOptions(field('node'), qualified.map(node => ({ value:node.id, label:node.id + (node.online ? ' · 在线' : ' · 离线') })), '自动选择兼容设备');
  const nodeId = field('node').value;
  const catalogs = qualified.filter(node => !nodeId || node.id === nodeId)
    .map(node => list(node.workerCatalog).find(agent => agent.harness === harness));
  const available = catalogs.filter(catalog => catalog?.modelsStatus === 'available');
  const models = available.flatMap(catalog => catalog.models);
  updateWorkerOptions(field('model'), [...new Map(models.map(model => [model.id, { value:model.id, label:model.label || model.id }])).values()], '使用原生默认模型');
  const modelId = field('model').value;
  const efforts = new Set(models.filter(model => model.id === modelId).flatMap(model => list(model.efforts)));
  updateWorkerOptions(field('effort'), [...efforts].map(value => ({ value, label:value })), '使用原生默认力度');
  field('effort').disabled = !efforts.size;
  const notes = [];
  if (harness && (!profileIds.size || (profileId && !qualified.length)))
    notes.push('没有兼容的执行设备。');
  else if (profileId && !available.length)
    notes.push('暂无模型目录。可用默认模型，或在执行设备中刷新目录。');
  else if (modelId && !efforts.size)
    notes.push('此模型使用原生默认思考力度。');
  if (editingPreset) notes.push('修改只影响新任务。');
  $('#preset-catalog-status').textContent = notes.join(' ');
}
function editWorkerPreset(preset) {
  const form = $('#preset-form');
  editingPreset = preset ? { id:preset.id, expectedRevision:preset.revision } : undefined;
  form.reset();
  for (const name of ['harness', 'profile', 'node', 'model', 'effort']) presetField(name).value = '';
  renderPresetFields();
  if (preset) {
    for (const [name, key] of [['harness','harness'],['profile','agentProfileId'],['node','nodeId'],['model','model'],['effort','effort']]) {
      const value = preset[key];
      const field = presetField(name);
      if (value && ![...field.options].some(option => option.value === value)) {
        const option = element('option', value + '（当前不可用）');
        option.value = value;
        option.disabled = true;
        field.append(option);
      }
      field.value = value || '';
      renderPresetFields();
    }
    for (const name of ['name','description','style','codexSandbox','codexApprovalPolicy'])
      presetField(name).value = preset[name] || '';
    presetField('useDefault').checked = !!preset.defaultForOwner;
  }
  $('#preset-editor').open = true;
  presetField('name').focus();
}
function renderWorkerPresets() {
  renderList('#worker-presets', list(state.workerPresets), preset => {
    const card = item(preset.name, preset.description, [workerHarnessLabel(preset.harness), preset.agentProfileId,
      preset.model || '原生默认模型', preset.effort, preset.nodeId || '自动选设备',
      preset.codexSandbox, preset.codexApprovalPolicy,
      'v' + preset.revision, preset.defaultForOwner ? '主人默认' : ''].filter(Boolean).join(' · '));
    button(card, '编辑', () => editWorkerPreset(preset), {className:'text-button'});
    return card;
  }, '暂无预设。');
  renderPresetFields();
}
function addNodeCatalog(card, node) {
  if (!list(node.roles).includes('harness')) return;
  for (const entry of list(node.workerCatalog)) {
    const status = {ready:'握手成功',installed:'已安装',missing:'未找到',unavailable:'探测失败'}[entry.status];
    const models = entry.modelsStatus === 'stale' ? '上次目录已过期' : entry.modelsStatus === 'available'
      ? list(entry.models).length + ' 个模型' : '可选模型未知';
    card.append(element('p', [workerHarnessLabel(entry.harness), entry.enabled ? '已启用' : '未启用',
      status, entry.version, models, time(entry.checkedAt)].filter(Boolean).join(' · '), 'meta'));
  }
  if (!list(node.workerCatalog).length) card.append(element('p','尚未收到此设备的 Agent 发现结果。','meta'));
  button(card, '刷新 Agent 目录', () => action(() => api('/v1/nodes/' + encodeURIComponent(node.id) + '/worker-catalog/refresh',{}), '已请求设备刷新目录'), {className:'text-button'});
}
function wireWorkerPresets() {
  const form = $('#preset-form');
  $('#worker-preset').addEventListener('change',renderHarnessSelection);
  $('#preset-reset').addEventListener('click',() => editWorkerPreset());
  const dependents = {harness:['profile','node','model','effort','codexSandbox','codexApprovalPolicy'],profile:['node','model','effort'],node:['model','effort'],model:['effort']};
  for (const [name, children] of Object.entries(dependents))
    presetField(name).addEventListener('change',() => {
      for (const child of children) presetField(child).value = '';
      renderPresetFields();
    });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const payload = { ...editingPreset, name:presetField('name').value, harness:presetField('harness').value,
      agentProfileId:presetField('profile').value, defaultForOwner:presetField('useDefault').checked };
    for (const [name,key] of [['description','description'],['node','nodeId'],['model','model'],['effort','effort'],['style','style']]) {
      const value = presetField(name).value.trim();
      if (value) payload[key] = value;
    }
    if (payload.harness === 'codex') {
      for (const key of ['codexSandbox', 'codexApprovalPolicy']) {
        const value = presetField(key).value;
        if (value) payload[key] = value;
      }
    }
    if (await action(() => api('/v1/worker-presets',payload),'Worker 预设已保存')) {
      editWorkerPreset();
      $('#preset-editor').open = false;
    }
  });
}
`;
