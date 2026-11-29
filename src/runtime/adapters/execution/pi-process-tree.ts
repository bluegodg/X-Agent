import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export interface ProcessIdentity {
  pid: number;
  parent: number;
  born: string;
}

/** Observed owned descendants, not an OS sandbox or a detector of arbitrary escaped/remote work. */
export class OwnedProcessTree {
  private readonly known = new Map<number, ProcessIdentity>();
  private rootExitedAt?: number;
  constructor(
    private readonly root: ChildProcess,
    private readonly earliest = Date.now() - 5000,
  ) {
    root.once('exit', () => {
      this.rootExitedAt = Date.now();
    });
  }
  private async windowsProcesses(): Promise<ProcessIdentity[]> {
    const script =
      "@(Get-CimInstance Win32_Process | ForEach-Object { @{pid=[int]$_.ProcessId;parent=[int]$_.ParentProcessId;born=$_.CreationDate.ToUniversalTime().ToString('o')} }) | ConvertTo-Json -Compress";
    const { stdout } = await execute(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 5000, maxBuffer: 4_000_000 },
    );
    const parsed = JSON.parse(stdout || '[]') as ProcessIdentity | ProcessIdentity[];
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  async alive(): Promise<boolean> {
    if (!this.root.pid) return false;
    if (process.platform !== 'win32') {
      try {
        process.kill(-this.root.pid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
        throw error;
      }
    }
    const processes = await this.windowsProcesses();
    const byPid = new Map(processes.map((item) => [item.pid, item]));
    const roots = new Set(
      [...this.known.values()]
        .filter((item) => byPid.get(item.pid)?.born === item.born)
        .map((item) => item.pid),
    );
    const root = byPid.get(this.root.pid);
    if (
      root &&
      Date.parse(root.born) >= this.earliest &&
      (!this.rootExitedAt || Date.parse(root.born) <= this.rootExitedAt)
    )
      roots.add(root.pid);
    for (const item of processes) {
      if (Date.parse(item.born) < this.earliest) continue;
      let ancestor: ProcessIdentity | undefined = item;
      const seen = new Set<number>();
      while (ancestor && !seen.has(ancestor.pid)) {
        seen.add(ancestor.pid);
        if (roots.has(ancestor.pid)) {
          this.known.set(item.pid, item);
          break;
        }
        if (
          roots.has(ancestor.parent) ||
          (ancestor.parent === this.root.pid &&
            (!this.rootExitedAt || Date.parse(ancestor.born) <= this.rootExitedAt))
        ) {
          this.known.set(item.pid, item);
          break;
        }
        ancestor = byPid.get(ancestor.parent);
      }
    }
    return [...this.known.values()].some((item) => byPid.get(item.pid)?.born === item.born);
  }
  async stop(timeoutMs = 10_000): Promise<void> {
    if (!this.root.pid) return;
    if (process.platform !== 'win32') {
      try {
        process.kill(-this.root.pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      const polite = Date.now() + Math.min(1000, timeoutMs / 2);
      while (Date.now() < polite && (await this.alive())) await new Promise((done) => setTimeout(done, 30));
      if (await this.alive()) {
        try {
          process.kill(-this.root.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    } else {
      // Populate descendants before terminating anything; never kill a restored journal's unverified PID.
      await this.alive();
      const current = new Map((await this.windowsProcesses()).map((item) => [item.pid, item]));
      const targets = [...this.known.values()].filter((item) => current.get(item.pid)?.born === item.born);
      for (const target of targets.reverse()) {
        if (
          !(await this.windowsProcesses()).some(
            (item) => item.pid === target.pid && item.born === target.born,
          )
        )
          continue;
        await execute('taskkill.exe', ['/PID', String(target.pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 5000,
        }).catch(async (error) => {
          if (
            (await this.windowsProcesses()).some(
              (item) => item.pid === target.pid && item.born === target.born,
            )
          )
            throw error;
        });
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (await this.alive()) {
      if (Date.now() >= deadline)
        throw Error('Owned process descendants did not have a confirmed stop before the deadline');
      await new Promise((done) => setTimeout(done, 50));
    }
  }
}
