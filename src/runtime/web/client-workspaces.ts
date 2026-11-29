export const clientWorkspaces = String.raw`
let workspaceBrowserEpoch = 0;
function workspaceEndpoint(id, action, path, version) {
  const query = new URLSearchParams({ path: path || '.' });
  if (version) query.set('version', version);
  return '/v1/workspaces/' + encodeURIComponent(id) + '/' + action + '?' + query;
}
async function workspaceRequest(url, options = {}, session = ownerSession) {
  const response = await fetch(url, { ...options, mode: 'same-origin', credentials: 'same-origin' });
  if (session !== ownerSession) throw Error('主人身份已改变');
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw Error(detail.error || ('工作区访问失败（' + response.status + '）'));
  }
  return response;
}
async function downloadWorkspaceFile(file) {
  try {
    const session = ownerSession;
    const urlPath = file.revision
      ? workspaceEndpoint(file.workspaceId, 'sync/content', file.path) + '&revision=' + file.revision
      : workspaceEndpoint(file.workspaceId, 'content', file.path, file.version);
    const response = await workspaceRequest(urlPath, {}, session);
    const blob = await response.blob();
    if (ownerSession !== session) return;
    const link = element('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = file.path.split('/').at(-1);
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  } catch (error) { notify(error.message, true); }
}
function workspaceReplyBody(reply) {
  const body = element('div', undefined, 'stack');
  body.append(markdown(reply.text || '已处理工作区请求。'));
  if (reply.artifact) button(body, '下载已交付的 ' + reply.artifact.name, () => downloadArtifact(reply.artifact), { icon:'download' });
  if (reply.file) button(body, '下载 ' + reply.file.path.split('/').at(-1), () => downloadWorkspaceFile(reply.file), { icon:'download' });
  if (list(reply.entries).length) {
    const entries = element('ul');
    for (const entry of reply.entries) entries.append(element('li',entry));
    body.append(entries);
  }
  return body;
}
function populateWorkspaceSelector(nodeId) {
  const select = $('#worker-workspace');
  if (select) updateWorkerOptions(select, list(state.workspaces)
    .filter(workspace => workspace.kind === 'registered' && workspace.access === 'write' && (!nodeId || nodeId === workspace.nodeId))
    .map(workspace => ({ value: workspace.id, label: workspace.name + ' · ' + workspace.nodeId + (workspace.online ? '' : ' · 离线') })), '由中控选择工作区');
}
function appendWorkspaceBindings(root, data) {
  if (!list(data.workspaceBindings).length) return;
  root.append(element('h3','工作区'));
  for (const binding of data.workspaceBindings) {
    const current = binding.assignmentId === (data.task || data).currentAssignmentId;
    const stateLabel = current ? '当前派工' : '历史派工';
    const card = item(binding.name || '未登记工作区', binding.rootPath, [stateLabel, binding.nodeId,
      binding.confirmed ? '节点已确认目录' : '未确认实际目录', binding.reason].filter(Boolean).join(' · '));
    if (binding.sessionRef) card.append(element('p','会话 ' + binding.sessionRef,'meta'));
    if (binding.workspaceId) {
      const workspace = list(state.workspaces).find(value => value.id === binding.workspaceId);
      if (workspace && current) appendWorkspaceSync(card,workspace);
      const control = button(card, binding.online ? '浏览工作区' : '设备离线', () => openWorkspaceBrowser(workspace || { id:binding.workspaceId, name:binding.name, nodeId:binding.nodeId, access:'read' }), { className:'text-button' });
      control.disabled = !binding.online;
      for (const file of list(binding.files)) {
        const kind = ({input:'输入材料',written:'已记录写入',delivered:'已交付'})[file.kind] || file.kind;
        const row = element('div',undefined,'row');
        row.append(element('span',kind + ' · ' + file.path,'meta'));
        const download = button(row, file.version ? '核对版本并下载' : '下载当前文件', () => downloadWorkspaceFile({workspaceId:binding.workspaceId,path:file.path,version:file.version}), {className:'text-button'});
        if (file.version) download.title = '仅当设备上的当前文件与记录的内容版本相符时下载';
        download.disabled = !binding.online;
        card.append(row);
      }
    }
    root.append(card);
  }
}
function renderWorkspaceSettings() {
  if (!$('#registered-workspaces')) return;
  const form = $('#register-workspace');
  const nodes = list(state.nodes);
  updateWorkerOptions(form.elements.namedItem('nodeId'),nodes.map(node => ({value:node.id,label:node.id + (node.online ? '' : ' · 离线')})),'选择设备');
  renderList('#registered-workspaces', list(state.workspaces).filter(workspace => workspace.kind === 'registered'), workspace => {
    const card = item(workspace.name, workspace.rootPath, [workspace.nodeId, workspace.online ? '在线' : '离线', workspace.access === 'write' ? '可读写' : '只读'].join(' · '));
    button(card, '浏览目录', () => openWorkspaceBrowser(workspace), {className:'text-button'}).disabled = !workspace.online;
    appendWorkspaceSync(card,workspace);
    return card;
  }, '尚未登记项目目录。');
}
function appendWorkspaceSync(card,workspace) {
  const sync = workspace.sync || {enabled:false};
  const base = '/v1/workspaces/' + encodeURIComponent(workspace.id) + '/sync';
  const update = (path, body, text) => action(() => api(base + path,body),text);
  if (!sync.enabled) {
    button(card,'开启云端同步',()=>update('',{enabled:true},'已开启此目录的云端同步'),{className:'text-button'});
    return;
  }
  const writer = list(sync.nodes).find(node => node.nodeId === sync.writerNodeId);
  const last = sync.revision ? '云端版本 ' + sync.revision + ' · ' + sync.files + ' 个文件' : '正在准备首次云端版本';
  card.append(element('p',last + ' · 写入设备 ' + sync.writerNodeId + (sync.online ? '' : '（离线）'),'meta'));
  if (sync.revision) button(card,'查看已同步版本',()=>openWorkspaceBrowser(workspace,'.',sync.revision),{className:'text-button'});
  if (writer?.at) card.append(element('p','最近核对 '+new Date(writer.at).toLocaleString(),'meta'));
  const problem = list(sync.nodes).find(node=>(node.nodeId===sync.writerNodeId || node.nodeId===sync.handoff?.targetNodeId)
    && (node.state==='conflict'||node.state==='error'));
  if (problem) card.append(element('p',problem.nodeId+' · '+(problem.message || '工作区尚未同步完成。'),'meta'));
  if (sync.handoff) {
    const move=sync.handoff;
    card.append(element('p','交接到 '+move.targetNodeId+(sync.online?'，正在核对两个设备的工作区。':'，原设备离线，本地可能还有未上传的修改。'),'meta'));
    if (!sync.online && sync.revision) button(card,'确认用云端版本 '+sync.revision+' 继续',
      ()=>update('/use-version',{handoffId:move.id,revision:sync.revision},'已选择此版本，等待目标设备准备就绪'),{className:'text-button'});
    button(card,'取消交接',()=>update('/cancel',{handoffId:move.id},'已取消工作区交接'),{className:'text-button'});
  } else {
    const targets=list(state.nodes).filter(node=>node.id!==sync.writerNodeId && !node.id.startsWith('peer:'));
    if(targets.length) button(card,'切换写入设备',async()=>{
      const result=await askDialog('工作区切换设备',[{name:'targetNodeId',label:'目标设备',type:'select',options:targets.map(node=>[node.id,node.id]),required:true}],'开始交接');
      if(result) await update('/handoff',result,'已请求工作区交接');
    },{className:'text-button'});
  }
}
async function openWorkspaceBrowser(workspace, path = '.', revision) {
  const dialog = $('#workspace-browser');
  const seq = ++workspaceBrowserEpoch, session = ownerSession;
  const current = () => seq === workspaceBrowserEpoch && dialog.open && ownerSession === session;
  if (!dialog.open) dialog.showModal();
  $('#workspace-browser-title').textContent = workspace.name || workspace.id;
  $('#workspace-browser-path').textContent = (revision?'云端版本 '+revision:workspace.nodeId) + ' · /' + (path === '.' ? '' : path);
  const listRoot = $('#workspace-browser-entries'), actions = $('#workspace-browser-actions');
  listRoot.replaceChildren(element('p','正在读取目录…','meta'));
  actions.replaceChildren();
  try {
    const data = await api(workspaceEndpoint(workspace.id,revision?'sync/entries':'entries',path)+(revision?'&revision='+revision:''));
    if (!current()) return;
    listRoot.replaceChildren();
    if (path !== '.') button(actions, '上一级', () => openWorkspaceBrowser(workspace, path.split('/').slice(0,-1).join('/') || '.',revision));
    const child = name => path === '.' ? name : path + '/' + name;
    if (workspace.access === 'write' && !revision) {
      button(actions, '新建目录', async () => {
        const answer = await askDialog('新建目录', [{name:'name',label:'目录名',required:true}], '创建');
        if (!answer || !current()) return;
        try {
          if (!answer.name || /[\\/]/u.test(answer.name)) throw Error('请输入单个目录名称');
          await workspaceRequest('/v1/workspaces/' + encodeURIComponent(workspace.id) + '/directories', {
            method:'POST', headers:{'content-type':'application/json','idempotency-key':crypto.randomUUID()},
            body:JSON.stringify({path:child(answer.name)}) }, session);
          if (current()) await openWorkspaceBrowser(workspace,path);
        } catch (error) { if (current()) notify(error.message,true); }
      });
      const input = element('input');
      input.type = 'file';
      input.hidden = true;
      actions.append(input);
      button(actions, '上传新文件', () => input.click());
      input.addEventListener('change', async () => {
        const file = input.files[0]; if (!file || !current()) return;
        try {
          if (file.size > 32*1024*1024) throw Error('文件超过 32 MiB');
          await workspaceRequest(workspaceEndpoint(workspace.id,'content',child(file.name)), {
            method:'PUT',headers:{'content-type':'application/octet-stream','idempotency-key':crypto.randomUUID()},body:file
          },session);
          if (current()) await openWorkspaceBrowser(workspace,path);
        } catch (error) { if (current()) { input.value=''; notify(error.message,true); } }
      });
    }
    if (!list(data.entries).length) listRoot.append(element('p','目录为空。','meta'));
    for (const entry of list(data.entries)) {
      const row = element('div',undefined,'item');
      const label = entry.name + (entry.kind === 'link' ? ' · 链接' : '');
      if (entry.kind === 'directory' || entry.targetKind === 'directory') button(row, label + '/', () => openWorkspaceBrowser(workspace,entry.path,revision), {className:'text-button'});
      else if(entry.kind==='link' && entry.targetKind !== 'file') row.append(element('span',label));
      else {
        row.append(element('span',label));
        button(row,'下载',() => downloadWorkspaceFile({workspaceId:workspace.id,path:entry.path,revision}),{className:'text-button'});
      }
      listRoot.append(row);
    }
  } catch (error) {
    if (current()) listRoot.replaceChildren(element('p',error.message,'meta'));
  }
}
function wireWorkspaces() {
  $('#workspace-browser-close').addEventListener('click',() => $('#workspace-browser').close());
  $('#workspace-browser').addEventListener('close',() => {
    workspaceBrowserEpoch++;
    $('#workspace-browser-actions').replaceChildren();
    $('#workspace-browser-entries').replaceChildren();
  });
  $('#register-workspace').addEventListener('submit',async event => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const body = Object.fromEntries(new FormData(form));
    if (await action(() => api('/v1/workspaces',body),'工作区已登记')) form.reset();
  });
}
`;
