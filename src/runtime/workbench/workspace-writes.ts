// Save the original body before sending. An interrupted browser must be able to
// ask the device about the same write, even if the user has since edited the file.
export type WorkspaceWrite = {
  id: string;
  workspaceId: string;
  path: string;
  file?: File;
};

async function transaction<T>(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open('x-agent-workspace-writes', 1);
    open.onupgradeneeded = () => {
      const store = open.result.createObjectStore('writes', { keyPath: 'id' });
      store.createIndex('workspace', 'workspaceId');
      store.createIndex('destination', ['workspaceId', 'path'], { unique: true });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = database.transaction('writes', mode);
      const request = run(tx.objectStore('writes'));
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(request.error ?? tx.error);
    });
  } finally {
    database.close();
  }
}

export async function rememberWrite(write: WorkspaceWrite) {
  try {
    await transaction('readwrite', store => store.add(write));
  } catch (error) {
    if (error instanceof DOMException && error.name === 'ConstraintError')
      throw Error('此路径已有待核对的写入，请重试原操作。');
    throw error;
  }
}

export function pendingWrites(workspaceId: string): Promise<WorkspaceWrite[]> {
  return transaction('readonly', store => store.index('workspace').getAll(workspaceId));
}

export function forgetWrite(id: string) {
  return transaction('readwrite', store => store.delete(id));
}
