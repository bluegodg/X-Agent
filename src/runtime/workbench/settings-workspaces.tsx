import { useEffect, useRef, useState } from 'react';
import { localId, request } from './api.js';
import type { ProjectWorkspace, WorkerNode } from './models.js';
import { Command, Field, Row, SettingsForm, errorMessage, formText, pathId, present } from './settings-ui.js';
import { forgetWrite, pendingWrites, rememberWrite, type WorkspaceWrite } from './workspace-writes.js';

type FileEntry = {
  name: string;
  path: string;
  kind: 'file' | 'directory' | 'link';
  targetKind?: 'file' | 'directory';
};

function workspaceBase(id: string) {
  return '/v1/workspaces/' + pathId(id);
}

function fileUrl(id: string, method: 'entries' | 'content', path: string, revision?: number) {
  const parameters = new URLSearchParams({ path });
  if (revision !== undefined) parameters.set('revision', String(revision));
  return workspaceBase(id) + (revision === undefined ? '/' : '/sync/') + method + '?' + parameters;
}

async function fileRequest(url: string, options?: RequestInit) {
  const response = await fetch(url, {
    ...options,
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => undefined);
    throw Object.assign(Error(detail?.error ?? '文件访问失败（' + response.status + '）'), {
      status: response.status,
      settled: response.headers.get('x-workspace-write-settled') === 'true',
    });
  }
  return response;
}

function WorkspaceBrowser({
  workspace,
  revision,
  close,
}: {
  workspace: ProjectWorkspace;
  revision?: number;
  close: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const uploadInput = useRef<HTMLInputElement>(null);
  const fileRequests = useRef<AbortController | null>(null);
  const [path, setPath] = useState('.');
  const [version, setVersion] = useState(0);
  const [listing, setListing] = useState<FileEntry[]>();
  const [directoryEditor, setDirectoryEditor] = useState(false);
  const [failure, setFailure] = useState('');
  const [fileBusy, setFileBusy] = useState(false);
  const [writes, setWrites] = useState<WorkspaceWrite[]>([]);
  const [writesVersion, setWritesVersion] = useState(0);
  const writable = revision === undefined && workspace.access === 'write';

  useEffect(() => {
    if (!writable) return;
    let active = true;
    pendingWrites(workspace.id).then(
      result => { if (active) setWrites(result); },
      error => { if (active) setFailure(errorMessage(error)); },
    );
    return () => { active = false; };
  }, [workspace.id, writable, writesVersion]);

  useEffect(() => {
    const element = dialog.current!;
    const pending = new AbortController();
    fileRequests.current = pending;
    element.showModal();
    return () => {
      pending.abort();
      if (element.open) element.close();
    };
  }, []);

  useEffect(() => {
    const pending = new AbortController();
    setListing(undefined);
    setFailure('');
    request<{ entries: FileEntry[] }>(fileUrl(workspace.id, 'entries', path, revision), {
      signal: pending.signal,
    })
      .then((result) => {
        if (!pending.signal.aborted) setListing(result.entries ?? []);
      })
      .catch((error: unknown) => {
        if (!pending.signal.aborted) setFailure(errorMessage(error));
      });
    return () => pending.abort();
  }, [path, revision, version, workspace.id]);

  function child(name: string) {
    if (!name || /[\\/]/u.test(name)) throw Error('请输入单个文件或目录名称。');
    return path === '.' ? name : path + '/' + name;
  }

  function refreshDirectory() {
    setVersion((current) => current + 1);
  }

  async function submitWrite(write: WorkspaceWrite, retry = false) {
    setFileBusy(true);
    setFailure('');
    try {
      if (!retry) await rememberWrite(write);
      setDirectoryEditor(false);
      const { workspaceId, path, file } = write;
      const url = file ? fileUrl(workspaceId, 'content', path) : workspaceBase(workspaceId) + '/directories';
      try {
        await fileRequest(url, {
          method: file ? 'PUT' : 'POST',
          headers: {
            'content-type': file ? 'application/octet-stream' : 'application/json',
            'idempotency-key': write.id,
          },
          body: file ?? JSON.stringify({ path }),
          signal: fileRequests.current?.signal,
        });
      } catch (error) {
        const { status, settled } = error as { status?: number; settled?: boolean };
        const rejected = status && status >= 400 && status < 500 && ![401, 408, 429].includes(status);
        if (settled || (!retry && rejected)) await forgetWrite(write.id);
        throw error;
      }
      await forgetWrite(write.id);
      refreshDirectory();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setWritesVersion(current => current + 1);
      setFileBusy(false);
    }
  }

  async function createWrite(name: string, file?: File) {
    try {
      if (file && file.size > 32 * 1024 * 1024) throw Error('文件超过 32 MiB。');
      await submitWrite({ id: localId(), workspaceId: workspace.id, path: child(name), file });
    } catch (error) {
      setFailure(errorMessage(error));
    }
  }

  async function download(entry: FileEntry) {
    const signal = fileRequests.current?.signal;
    const response = await fileRequest(fileUrl(workspace.id, 'content', entry.path, revision), { signal });
    const contents = await response.blob();
    signal?.throwIfAborted();
    const downloadUrl = URL.createObjectURL(contents);
    const link = document.createElement('a');
    link.href = downloadUrl;
    link.download = entry.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(downloadUrl), 2000);
  }

  return (
    <dialog
      ref={dialog}
      id="workspace-browser"
      className="settings-dialog"
      aria-labelledby="workspace-browser-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
    >
      <div className="section-heading">
        <h2 id="workspace-browser-title">{workspace.name}</h2>
        <button type="button" className="button" onClick={close}>
          关闭
        </button>
      </div>
      <p className="muted" id="workspace-browser-path">
        {revision === undefined ? workspace.nodeId : '云端版本 ' + revision} · /{path === '.' ? '' : path}
      </p>
      <div className="actions">
        {path !== '.' && (
          <button
            type="button"
            className="button"
            disabled={fileBusy}
            onClick={() => setPath(path.split('/').slice(0, -1).join('/') || '.')}
          >
            上一级
          </button>
        )}
        {writable && (
          <>
            <button
              type="button"
              className="button"
              disabled={fileBusy}
              onClick={() => setDirectoryEditor((open) => !open)}
            >
              新建目录
            </button>
            <button
              type="button"
              className="button"
              disabled={fileBusy}
              onClick={() => uploadInput.current?.click()}
            >
              上传新文件
            </button>
            <input
              ref={uploadInput}
              type="file"
              hidden
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = '';
                if (file) void createWrite(file.name, file);
              }}
            />
          </>
        )}
      </div>
      {writes.map(write => (
        <Row key={write.id} title={write.path} detail={write.file ? '待核对的文件上传' : '待核对的目录创建'}
          actions={<button type="button" className="button" disabled={fileBusy}
            onClick={() => void submitWrite(write, true)}>重试原操作</button>} />
      ))}
      {directoryEditor && (
        <SettingsForm label="创建目录" submit={values => createWrite(formText(values, 'name'))} cancel={() => setDirectoryEditor(false)}>
          <Field label="目录名">
            <input name="name" required autoFocus />
          </Field>
        </SettingsForm>
      )}
      {failure && (
        <p className="error" role="alert">
          {failure}
        </p>
      )}
      {!listing && !failure && (
        <p className="muted" role="status">
          正在读取目录…
        </p>
      )}
      {listing?.length === 0 && <p className="muted">目录为空</p>}
      <div id="workspace-browser-entries">
        {listing?.map((entry) => {
          const directory = entry.kind === 'directory' || entry.targetKind === 'directory';
          const file = entry.kind === 'file' || entry.targetKind === 'file';
          return (
            <Row
              key={entry.path}
              title={entry.name + (directory ? '/' : '')}
              detail={entry.kind === 'link' ? '链接' : undefined}
              actions={
                directory ? (
                  <button
                    type="button"
                    className="button"
                    disabled={fileBusy}
                    onClick={() => {
                      setDirectoryEditor(false);
                      setPath(entry.path);
                    }}
                  >
                    打开
                  </button>
                ) : file ? (
                  <Command run={() => download(entry)} label={'下载 ' + entry.name}>
                    下载
                  </Command>
                ) : undefined
              }
            />
          );
        })}
      </div>
    </dialog>
  );
}

function WorkspaceItem({
  workspace,
  nodes,
  reload,
  browse,
}: {
  workspace: ProjectWorkspace;
  nodes: WorkerNode[];
  reload: () => Promise<void>;
  browse: (revision?: number) => void;
}) {
  const [handoffEditor, setHandoffEditor] = useState(false);
  const sync = workspace.sync;
  const handoff = sync?.handoff;
  const targets = nodes.filter((node) => node.id !== sync?.writerNodeId && !node.id.startsWith('peer:'));
  async function syncRequest(path: string, body: unknown) {
    await request(workspaceBase(workspace.id) + '/sync' + path, { body });
    await reload();
  }
  const issue = sync?.nodes?.find(
    (node) =>
      [sync.writerNodeId, handoff?.targetNodeId].includes(node.nodeId) &&
      (node.state === 'conflict' || node.state === 'error'),
  );
  return (
    <div className="settings-workspace">
      <Row
        title={workspace.name}
        detail={workspace.rootPath}
        actions={
          <button className="button" type="button" onClick={() => browse()}>
            浏览目录
          </button>
        }
      >
        <p className="muted">
          {workspace.nodeId} · {workspace.online ? '在线' : '离线'} ·{' '}
          {workspace.access === 'write' ? '可读写' : '只读'}
        </p>
        {sync?.enabled && (
          <p className="muted">
            {sync.revision
              ? '云端版本 ' + sync.revision + ' · ' + (sync.files ?? 0) + ' 个文件'
              : '正在准备首个云端版本'}
            {sync.writerNodeId && ' · 写入设备 ' + sync.writerNodeId + (sync.online ? '' : '（离线）')}
          </p>
        )}
        {issue && <p className="error">{issue.message || '工作区尚未同步完成。'}</p>}
        {handoff && (
          <p className="muted">
            正在交接到 {handoff.targetNodeId}
            {sync?.online ? '' : '，原设备可能还有未上传的修改。'}
          </p>
        )}
        <div className="actions">
          {!sync?.enabled && <Command run={() => syncRequest('', { enabled: true })}>开启云端同步</Command>}
          {sync?.enabled && sync.revision > 0 && (
            <button type="button" className="button" onClick={() => browse(sync.revision)}>
              查看已同步版本
            </button>
          )}
          {sync?.enabled && !handoff && targets.length > 0 && (
            <button type="button" className="button" onClick={() => setHandoffEditor((open) => !open)}>
              切换写入设备
            </button>
          )}
          {handoff && (
            <Command run={() => syncRequest('/cancel', { handoffId: handoff.id })}>取消交接</Command>
          )}
          {handoff && sync && !sync.online && sync.revision > 0 && (
            <Command
              run={() => syncRequest('/use-version', { handoffId: handoff.id, revision: sync.revision })}
            >
              使用云端版本 {sync.revision} 继续
            </Command>
          )}
        </div>
      </Row>
      {handoffEditor && (
        <SettingsForm
          label="开始交接"
          cancel={() => setHandoffEditor(false)}
          submit={async (values) => {
            await syncRequest('/handoff', present(values));
            setHandoffEditor(false);
          }}
        >
          <Field label="目标设备">
            <select name="targetNodeId" required defaultValue="">
              <option value="">选择设备</option>
              {targets.map((node) => (
                <option key={node.id}>{node.id}</option>
              ))}
            </select>
          </Field>
        </SettingsForm>
      )}
    </div>
  );
}

export function ProjectWorkspaces({
  workspaces,
  nodes,
  reload,
}: {
  workspaces: ProjectWorkspace[];
  nodes: WorkerNode[];
  reload: () => Promise<void>;
}) {
  const [browser, setBrowser] = useState<{ workspace: ProjectWorkspace; revision?: number }>();
  const registered = workspaces.filter(({ kind }) => kind === 'registered');
  return (
    <>
      <div id="registered-workspaces">
        {!registered.length && <p className="muted">暂无项目工作区</p>}
        {registered.map((workspace) => (
          <WorkspaceItem
            key={workspace.id}
            workspace={workspace}
            nodes={nodes}
            reload={reload}
            browse={(revision) => setBrowser({ workspace, revision })}
          />
        ))}
      </div>
      <details className="settings-editor">
        <summary>登记已有目录</summary>
        <SettingsForm
          id="register-workspace"
          label="登记工作区"
          success="工作区已登记"
          submit={async (values) => {
            await request('/v1/workspaces', { body: present(values) });
            await reload();
          }}
        >
          <div className="field-grid">
            <Field label="名称">
              <input name="name" required maxLength={240} />
            </Field>
            <Field label="所在设备">
              <select name="nodeId" required defaultValue="">
                <option value="">选择设备</option>
                {nodes.map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.id}
                    {node.online ? '' : ' · 离线'}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <Field label="设备上的完整目录">
            <input name="rootPath" required placeholder="例如 D:/Projects/service" />
          </Field>
          <Field label="访问权限">
            <select name="access">
              <option value="read">只读</option>
              <option value="write">读写，可用于派工</option>
            </select>
          </Field>
        </SettingsForm>
      </details>
      {browser && <WorkspaceBrowser {...browser} close={() => setBrowser(undefined)} />}
    </>
  );
}
