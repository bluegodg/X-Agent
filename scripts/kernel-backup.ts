import { backup, DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireHostLease } from '../src/host/lease.js';
import { acquireActivation } from '../src/runtime/activation.js';
import { writePrivateFile } from '../src/runtime/private-file.js';

export interface KernelBackupManifest {
  format: 'x-agent-kernel-backup-1';
  createdAt: string;
  agentId: string;
  ownerId: string;
  sourceDataDir: string;
  sourceArtifactRoot?: string;
  databases: Array<{ path: string; sha256: string }>;
  files: Array<{ path: string; sha256: string }>;
  externalArtifacts: boolean;
}
export interface KernelBackupOptions {
  dataDir: string;
  destination: string;
  activationDir: string;
  artifactRoot?: string;
  nodeDataDirs?: string[];
}
export interface KernelRestoreOptions {
  source: string;
  dataDir: string;
  activationDir: string;
  artifactRoot?: string;
}

const digest = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');
const modelSettingsFile = 'owner-access/model-settings.json';

// New manifests use '/'. Older snapshots used the separator of the machine that made them.
function portablePath(path: string, separator: string | RegExp): string {
  if (typeof path !== 'string') throw Error('Manifest contains an unsafe path');
  const parts = path.split(separator);
  if (parts.some(part => !part || part === '.' || part === '..' || /^[a-z]:/i.test(part) || /[\\\0]/.test(part)))
    throw Error('Manifest contains an unsafe or non-portable path');
  return parts.join('/');
}

// Owner login and device sessions belong to the destination. Only the model settings travel with the Host.
async function copyModelSettings(source: string, destination: string): Promise<void> {
  let settings: string;
  try {
    settings = await readFile(join(source, modelSettingsFile), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!writePrivateFile(join(destination, modelSettingsFile), settings, 'create'))
    throw Error('Destination already contains model settings');
}
const overlap = (a: string, b: string): boolean => {
  const inside = (parent: string, child: string) => {
    const path = relative(parent, child);
    return !path || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
  };
  return inside(a, b) || inside(b, a);
};
async function walk(directory: string): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error('Backup/restore refuses symbolic links in state');
    if (entry.isDirectory()) result.push(...(await walk(path)));
    else if (entry.isFile()) result.push(path);
    else throw new Error('Backup/restore requires ordinary state files');
  }
  return result;
}
async function copyOrdinary(
  source: string,
  destination: string,
  excluded = new Set<string>(),
): Promise<void> {
  await cp(source, destination, {
    recursive: true,
    force: false,
    errorOnExist: true,
    filter: async (path) => {
      const status = await lstat(path);
      if (status.isSymbolicLink()) throw Error('State symlink is not portable');
      return !excluded.has(path);
    },
  });
}

// Only runtime-owned locations receive SQLite handling. Files in projects and
// artifact directories, including SQLite files and their sidecars, are opaque.
function managedDatabase(path: string, stateRoots: Set<string>): boolean {
  if (!path.endsWith('.sqlite')) return false;
  for (const root of stateRoots) {
    const local = relative(root, path).split(sep).join('/');
    if (
      [
        'kernel.sqlite',
        'node-journal.sqlite',
        'workspace-sync.sqlite',
        'workspace-sync-device.sqlite',
        'workspace-mutations.sqlite',
        'claude-worker/input-receipts.sqlite',
      ].includes(local)
    )
      return true;
    if (/^(?:coordinator-native\/)?pi-sessions\/[^/]+\/[^/]+\.inputs\.sqlite$/.test(local)) return true;
    if (/^dsh-home(?:-[^/]+)?\/.+\.sqlite$/.test(local)) return true;
  }
  return false;
}
function identity(database: DatabaseSync): { agentId: string; ownerId: string } {
  const row = database.prepare("SELECT payload FROM metadata WHERE id='identity'").get();
  if (!row) throw new Error('Not an initialized new-kernel database');
  const value = JSON.parse(String(row.payload)) as { agentId?: unknown; ownerId?: unknown };
  if (typeof value.agentId !== 'string' || typeof value.ownerId !== 'string')
    throw new Error('Invalid kernel identity');
  return { agentId: value.agentId, ownerId: value.ownerId };
}
function checkDatabase(path: string): void {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const results = db.prepare('PRAGMA integrity_check').all();
    if (results.length !== 1 || Object.values(results[0])[0] !== 'ok')
      throw Error('SQLite integrity check failed');
  } finally {
    db.close();
  }
}
async function freshDirectory(path: string): Promise<void> {
  try {
    if ((await lstat(path)).isSymbolicLink()) throw Error('Destination cannot be a symbolic link');
    if ((await readdir(path)).length) throw Error('Destination must be a new or empty directory');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await mkdir(path, { recursive: true, mode: 0o700 });
}
async function snapshotDatabase(source: string, target: string): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const db = new DatabaseSync(source, { readOnly: true });
  try {
    await backup(db, target);
  } finally {
    db.close();
  }
  checkDatabase(target);
}

/** Host + identity leases are held throughout SQLite snapshots and ordinary file copying. */
export async function backupKernelState(options: KernelBackupOptions): Promise<KernelBackupManifest> {
  const dataDir = resolve(options.dataDir);
  const destination = resolve(options.destination);
  if (overlap(dataDir, destination)) throw Error('Backup destination must be separate from live state');
  const artifactRoot = options.artifactRoot ? resolve(options.artifactRoot) : undefined;
  if (artifactRoot && overlap(artifactRoot, destination))
    throw Error('Backup destination overlaps artifacts');
  if (
    artifactRoot &&
    artifactRoot !== dataDir &&
    relative(artifactRoot, dataDir).split(sep)[0] !== '..' &&
    !isAbsolute(relative(artifactRoot, dataDir))
  )
    throw Error('Artifact root must not contain the entire data directory');
  const db = new DatabaseSync(join(dataDir, 'kernel.sqlite'), { readOnly: true });
  let who: { agentId: string; ownerId: string };
  let nodeFolders: Set<string>;
  try {
    who = identity(db);
    nodeFolders = new Set(
      db
        .prepare('SELECT id FROM nodes')
        .all()
        .map((row) => 'node-' + row.id),
    );
  } finally {
    db.close();
  }
  const releaseIdentity = await acquireActivation(options.activationDir, who.agentId);
  const releases: Array<() => Promise<void>> = [];
  try {
    releases.push(await acquireHostLease(dataDir));
    const nodeDirs = new Set<string>();
    const realDataDir = await realpath(dataDir);
    for (const directory of options.nodeDataDirs ?? []) {
      const nodeDir = resolve(directory);
      if (!(await lstat(nodeDir)).isDirectory())
        throw Error('Node state directory must be an existing directory');
      manifestPath(dataDir, relative(dataDir, nodeDir));
      manifestPath(realDataDir, relative(realDataDir, await realpath(nodeDir)));
      nodeDirs.add(nodeDir);
    }
    for (const entry of await readdir(dataDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith('node-')) continue;
      const directory = join(dataDir, entry.name);
      const names = await readdir(directory);
      if (nodeFolders.has(entry.name) && names.includes('node-journal.sqlite')) nodeDirs.add(directory);
      else if (names.includes('host.lock')) {
        const lock = join(directory, 'host.lock');
        const stat = await lstat(lock);
        if (stat.isFile() && stat.size <= 4096) {
          const contents = await readFile(lock, 'utf8');
          try {
            if (JSON.parse(contents)?.kind === 'x-agent-process-lease') nodeDirs.add(directory);
          } catch {
            /* A project lock can contain arbitrary data. */
          }
        }
      }
    }
    for (const directory of nodeDirs) releases.push(await acquireHostLease(directory));
    const sources = await walk(dataDir);
    const stateRoots = new Set([dataDir, ...nodeDirs]);
    const excluded = new Set([...stateRoots].map((root) => join(root, 'host.lock')));
    // A restored Host establishes its own owner credentials on the destination device.
    excluded.add(join(dataDir, 'owner-access'));
    await freshDirectory(destination);
    const stateTarget = join(destination, 'state');
    const databases: KernelBackupManifest['databases'] = [];
    for (const source of sources.filter((path) => managedDatabase(path, stateRoots))) {
      const path = 'state/' + portablePath(relative(dataDir, source), sep);
      const target = join(destination, path);
      await snapshotDatabase(source, target);
      databases.push({ path, sha256: digest(await readFile(target)) });
      for (const suffix of ['', '-wal', '-shm']) excluded.add(source + suffix);
    }
    await copyOrdinary(dataDir, stateTarget, excluded);
    await copyModelSettings(dataDir, stateTarget);
    const externalArtifacts = !!artifactRoot && !overlap(dataDir, artifactRoot);
    if (externalArtifacts) {
      await walk(artifactRoot!);
      await copyOrdinary(artifactRoot!, join(destination, 'artifacts'));
    }
    const files: KernelBackupManifest['files'] = [];
    const databasePaths = new Set(databases.map((file) => file.path));
    for (const path of await walk(destination)) {
      const name = portablePath(relative(destination, path), sep);
      if (!databasePaths.has(name)) files.push({ path: name, sha256: digest(await readFile(path)) });
    }
    const manifest: KernelBackupManifest = {
      format: 'x-agent-kernel-backup-1',
      createdAt: new Date().toISOString(),
      ...who,
      sourceDataDir: dataDir,
      sourceArtifactRoot: artifactRoot,
      externalArtifacts,
      databases,
      files,
    };
    await writeFile(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2), {
      mode: 0o600,
      flag: 'wx',
    });
    return manifest;
  } finally {
    for (const release of releases.reverse()) await release();
    await releaseIdentity();
  }
}

function manifestPath(source: string, path: string): string {
  const target = resolve(source, path);
  const rel = relative(source, target);
  if (!rel || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel))
    throw Error('Manifest contains an unsafe path');
  return target;
}
export async function restoreKernelState(options: KernelRestoreOptions): Promise<KernelBackupManifest> {
  const source = resolve(options.source);
  const dataDir = resolve(options.dataDir);
  if (overlap(source, dataDir)) throw Error('Restore destination overlaps backup');
  const manifest = JSON.parse(await readFile(join(source, 'manifest.json'), 'utf8')) as KernelBackupManifest;
  if (
    manifest.format !== 'x-agent-kernel-backup-1' ||
    typeof manifest.agentId !== 'string' ||
    !Array.isArray(manifest.databases) ||
    !Array.isArray(manifest.files)
  )
    throw Error('Unsupported backup manifest');
  const actualFiles = await walk(source);
  const declaredFiles = new Set(['manifest.json']);
  for (const entry of [...manifest.databases, ...manifest.files]) {
    entry.path = portablePath(entry.path, /[\\/]/);
    if (declaredFiles.has(entry.path)) throw Error('Duplicate path in backup manifest');
    declaredFiles.add(entry.path);
  }
  if (manifest.databases.some(file => !file.path.startsWith('state/') || file.path.startsWith('state/owner-access/')))
    throw Error('Database does not belong to portable Host state');
  if (
    actualFiles.some((path) => !declaredFiles.has(portablePath(relative(source, path), sep))) ||
    declaredFiles.size !== actualFiles.length
  )
    throw Error('Backup file manifest does not match snapshot contents');
  for (const file of [...manifest.databases, ...manifest.files])
    if (digest(await readFile(manifestPath(source, file.path))) !== file.sha256)
      throw Error('Backup checksum mismatch');
  const kernel = manifest.databases.find((item) => item.path === 'state/kernel.sqlite');
  if (!kernel) throw Error('Backup has no kernel database');
  const inspect = new DatabaseSync(manifestPath(source, kernel.path), { readOnly: true });
  try {
    const who = identity(inspect);
    if (who.agentId !== manifest.agentId || who.ownerId !== manifest.ownerId)
      throw Error('Backup identity mismatch');
  } finally {
    inspect.close();
  }
  for (const file of manifest.databases) checkDatabase(manifestPath(source, file.path));
  const artifactRoot = options.artifactRoot ? resolve(options.artifactRoot) : undefined;
  if (manifest.externalArtifacts && !artifactRoot)
    throw Error('External artifacts require an explicit restore artifact root');
  if (artifactRoot && (overlap(source, artifactRoot) || overlap(dataDir, artifactRoot)))
    throw Error('External artifact destination must be independent');
  const releaseIdentity = await acquireActivation(options.activationDir, manifest.agentId);
  let releaseData: (() => Promise<void>) | undefined;
  try {
    await freshDirectory(dataDir);
    releaseData = await acquireHostLease(dataDir);
    if (manifest.externalArtifacts) await freshDirectory(artifactRoot!);
    const stateSource = join(source, 'state');
    const excluded = new Set(manifest.databases.map((file) => manifestPath(source, file.path)));
    excluded.add(join(stateSource, 'owner-access'));
    await copyOrdinary(stateSource, dataDir, excluded);
    await copyModelSettings(stateSource, dataDir);
    for (const file of manifest.databases) {
      const rel = file.path.slice('state/'.length);
      await snapshotDatabase(manifestPath(source, file.path), join(dataDir, rel));
    }
    if (manifest.externalArtifacts) await copyOrdinary(join(source, 'artifacts'), artifactRoot!);
    return manifest;
  } finally {
    await releaseData?.();
    await releaseIdentity();
  }
}

async function main(): Promise<void> {
  const [action, ...args] = process.argv.slice(2);
  const values = new Map<string, string>();
  const nodeDataDirs: string[] = [];
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith('--') || !args[i + 1]) throw Error('Options require --name value');
    if (args[i] === '--node-data-dir') nodeDataDirs.push(args[i + 1]);
    else values.set(args[i], args[i + 1]);
  }
  const dataDir = values.get('--data-dir') ?? process.env.X_AGENT_NEXT_DATA_DIR ?? '.x-agent-next';
  const activationDir =
    values.get('--activation-dir') ?? process.env.X_AGENT_ACTIVATION_DIR ?? '.x-agent-activation';
  const artifactRoot = values.get('--artifact-root');
  if (action === 'backup') {
    const destination = values.get('--to');
    if (!destination) throw Error('backup requires --to destination');
    await backupKernelState({ dataDir, destination, activationDir, artifactRoot, nodeDataDirs });
    console.log(`Kernel backup verified: ${resolve(destination)}`);
  } else if (action === 'restore') {
    const source = values.get('--from');
    if (!source) throw Error('restore requires --from backup-directory');
    const manifest = await restoreKernelState({ source, dataDir, activationDir, artifactRoot });
    console.log(`Kernel state restored: ${resolve(dataDir)}`);
    console.log('恢复后需要重新登录工作台。本机首次启动可在网页设密码，远程部署使用部署时配置的工作台密码。');
    if (!manifest.files.some((file) => file.path === 'state/' + modelSettingsFile))
      console.log('备份中没有工作台保存的模型设置。如曾在网页配置模型或 API Key，请在设置中重新填写。');
  } else
    throw Error('Use backup --to DIR or restore --from DIR, with --data-dir and --activation-dir as needed');
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Backup/restore failed');
    process.exitCode = 1;
  });
