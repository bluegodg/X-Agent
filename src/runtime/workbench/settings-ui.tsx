import { useState, type FormEvent, type ReactNode } from 'react';

export const pathId = encodeURIComponent;

export function dateLabel(value?: string | null): string {
  return value ? new Date(value).toLocaleString() : '未记录';
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : '操作未完成，请重试。';
}

export function formText(values: FormData, name: string): string {
  return String(values.get(name) ?? '');
}

export function formList(values: FormData, name: string): string[] {
  return formText(values, name)
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
}

export function present(values: FormData): Record<string, string> {
  return Object.fromEntries(
    [...values].flatMap(([key, value]) => (typeof value === 'string' && value !== '' ? [[key, value]] : [])),
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
}

export function Group({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="settings-group">
      <div className="section-heading">
        <h2>{title}</h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export function Row({
  title,
  detail,
  actions,
  children,
}: {
  title: string;
  detail?: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="list-row">
      <div className="settings-row-copy">
        <strong>{title}</strong>
        {detail && <p className="muted">{detail}</p>}
        {children}
      </div>
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

export function Command({
  children,
  run,
  success,
  disabled,
  label,
}: {
  children: ReactNode;
  run: () => Promise<unknown>;
  success?: string;
  disabled?: boolean;
  label?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();
  async function execute() {
    setBusy(true);
    setStatus(undefined);
    try {
      await run();
      if (success) setStatus({ text: success });
    } catch (error) {
      setStatus({ text: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <span className="settings-command">
      <button
        type="button"
        className="button"
        aria-label={label}
        disabled={disabled || busy}
        onClick={() => void execute()}
      >
        {children}
      </button>
      {status && (
        <span className={status.error ? 'error' : 'muted'} role="status">
          {status.text}
        </span>
      )}
    </span>
  );
}

export function SettingsForm({
  id,
  children,
  label,
  submit,
  cancel,
  success,
  reset = true,
  describedBy,
  statusId,
}: {
  id?: string;
  children: ReactNode;
  label: string;
  submit: (values: FormData) => Promise<unknown>;
  cancel?: () => void;
  success?: string;
  reset?: boolean;
  describedBy?: string;
  statusId?: string;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    setBusy(true);
    setStatus(undefined);
    try {
      await submit(new FormData(form));
      if (reset) form.reset();
      if (success) setStatus({ text: success });
    } catch (error) {
      setStatus({ text: errorMessage(error), error: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      id={id}
      className="form-stack"
      aria-describedby={describedBy}
      onSubmit={(event) => void save(event)}
    >
      {children}
      <div className="actions">
        {cancel && (
          <button type="button" className="button" onClick={cancel} disabled={busy}>
            取消
          </button>
        )}
        <button className="button primary" disabled={busy}>
          {label}
        </button>
      </div>
      {status && (
        <p role="status" id={statusId} className={status.error ? 'error' : 'muted'}>
          {status.text}
        </p>
      )}
    </form>
  );
}
