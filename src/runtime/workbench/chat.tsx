import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from '@assistant-ui/react';
import { ArrowDown, ArrowUp, CalendarClock, ChevronDown, ClipboardList, Copy, Download, FileImage, FileText, Sparkles } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { Task } from '../../kernel/tasks/types.js';
import { TaskReplyMark, WorkbenchMark, type TaskReplyMotion } from './agent-logo.js';
import { shortTime } from './models.js';
import { completionVersion } from './task-read.js';

export interface ChatArtifact {
  id: string;
  name: string;
  bytes?: number;
  mediaType?: string;
  href?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  replyKind?: 'answer' | 'open-question' | 'closed-question';
  text: string;
  createdAt?: string;
  artifacts?: readonly ChatArtifact[];
  label?: string;
  details?: ReactNode;
}

interface ChatProps {
  threadId?: string;
  messages: readonly ChatMessage[];
  task?: Task;
  hasRunningTask: boolean;
  onSend: (text: string) => Promise<void>;
  busy?: boolean;
  composerControls?: ReactNode;
  empty?: ReactNode;
  awaitingRouting?: boolean;
  workerContent?: ReactNode;
  onShowObservations?: () => void;
}

const suggestions = [
  { title: '整理资料', prompt: '帮我整理已有资料，提炼重点并写一份总结。', Icon: FileText },
  { title: '安排下一步', prompt: '帮我梳理接下来需要推进的工作，列出安排和需要补充的信息。', Icon: ClipboardList },
];

function convertMessage(message: ChatMessage): ThreadMessageLike {
  return {
    id: message.id,
    role: message.role,
    content: [{ type: 'text', text: message.text }],
    ...(message.createdAt && { createdAt: new Date(message.createdAt) }),
  };
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="chat-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          img: ({ alt }) => alt ? <span>{alt}</span> : null,
          pre: ({ children }) => <pre tabIndex={0}>{children}</pre>,
          table: ({ children }) => <div className="chat-table" tabIndex={0}><table>{children}</table></div>,
          th: ({ node: _node, children, ...cell }) => <th {...cell} data-short={typeof children === 'string' && children.length <= 8}>{children}</th>,
          td: ({ node: _node, children, ...cell }) => <td {...cell} data-short={typeof children === 'string' && children.length <= 8}>{children}</td>,
        }}
      >{text}</ReactMarkdown>
    </div>
  );
}

const previewTextTypes = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json']);
const previewImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const previewTextBytes = 64 * 1024;
const previewImageBytes = 4 * 1024 * 1024;

function fileMediaType(value?: string | null) {
  return value?.split(';', 1)[0].trim().toLowerCase() ?? '';
}

function fileMetadata(artifact: ChatArtifact) {
  const extension = artifact.name.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase();
  if (artifact.bytes === undefined) return extension;
  const size = artifact.bytes < 1024 ? artifact.bytes + ' B'
    : artifact.bytes < 1024 * 1024 ? (artifact.bytes / 1024).toFixed(1) + ' KB'
    : (artifact.bytes / (1024 * 1024)).toFixed(1) + ' MB';
  return extension ? extension + ' · ' + size : size;
}

function TextArtifactPreview({ href, name }: { href: string; name: string }) {
  const [content, setContent] = useState<{ text: string; markdown: boolean }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const response = await fetch(href, {
          credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal: controller.signal,
        });
        const mediaType = fileMediaType(response.headers.get('content-type'));
        if (!response.ok || !previewTextTypes.has(mediaType)) {
          throw new Error('Preview unavailable');
        }
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength > previewTextBytes) throw new Error('Preview is too large');
        if (!controller.signal.aborted) setContent({
          text: new TextDecoder().decode(bytes),
          markdown: mediaType === 'text/markdown' || (mediaType === 'text/plain' && /\.(md|markdown)$/i.test(name)),
        });
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    }
    void load();
    return () => controller.abort();
  }, [href, name]);

  if (failed) return <p className="chat-artifact-preview-status" role="status">暂时无法预览，可下载查看。</p>;
  if (content === undefined) return <p className="chat-artifact-preview-status" role="status">正在读取文件…</p>;
  if (!content.text) return <p className="chat-artifact-preview-status">空文件</p>;
  return content.markdown
    ? <article className="chat-artifact-document" aria-label={name} tabIndex={0}><Markdown text={content.text} /></article>
    : <pre tabIndex={0}>{content.text}</pre>;
}

function ImageArtifactPreview({ href, name }: { href: string; name: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? <p className="chat-artifact-preview-status" role="status">暂时无法预览，可下载查看。</p>
    : <img src={href} alt={name} loading="lazy" decoding="async" onError={() => setFailed(true)} />;
}

function ArtifactCard({ artifact }: { artifact: ChatArtifact }) {
  const href = artifact.href ?? '/v1/artifacts/' + encodeURIComponent(artifact.id);
  const mediaType = fileMediaType(artifact.mediaType);
  const isImage = previewImageTypes.has(mediaType);
  const canPreview = artifact.href === undefined && artifact.bytes !== undefined && (
    (isImage && artifact.bytes <= previewImageBytes) || (previewTextTypes.has(mediaType) && artifact.bytes <= previewTextBytes)
  );
  const metadata = fileMetadata(artifact);
  const previewId = useId();
  const [open, setOpen] = useState(false);
  const FileIcon = isImage ? FileImage : FileText;

  return (
    <li className="chat-artifact-card">
      <div className="chat-artifact-header">
        <a className="chat-artifact" href={href} download={artifact.name} aria-label={'下载 ' + artifact.name} title={'下载 ' + artifact.name}>
          <span className="chat-artifact-icon"><FileIcon size={21} strokeWidth={1.55} aria-hidden="true" /></span>
          <span className="chat-artifact-caption">
            <strong>{artifact.name}</strong>
            {metadata && <small>{metadata}</small>}
          </span>
          <Download size={15} aria-hidden="true" />
        </a>
        {canPreview && <button
          type="button" className="button subtle chat-artifact-toggle" aria-expanded={open} aria-controls={previewId}
          aria-label={(open ? '收起 ' : '预览 ') + artifact.name} onClick={() => setOpen(!open)}
        >
          {open ? '收起' : '预览'}<ChevronDown size={13} aria-hidden="true" />
        </button>}
      </div>
      {canPreview && <div id={previewId} className="chat-artifact-preview" hidden={!open}>
        {open && (isImage ? <ImageArtifactPreview key={href} href={href} name={artifact.name} /> : <TextArtifactPreview key={href} href={href} name={artifact.name} />)}
      </div>}
    </li>
  );
}

function Message({ value, motion }: { value: ChatMessage; motion: TaskReplyMotion }) {
  const isUser = value.role === 'user';
  const author = value.label ?? (isUser ? '你' : value.replyKind ? 'X-Agent' : undefined);
  const timestamp = shortTime(value.createdAt);
  const content = <>
    {(author || timestamp) && <div className="chat-byline">
      {author && <span className="chat-message-label">{author}</span>}
      {timestamp && <time dateTime={value.createdAt}>{timestamp}</time>}
    </div>}
    {value.text && <div className="chat-bubble">
      {isUser ? <MessagePrimitive.Parts /> : <MessagePrimitive.Parts components={{ Text: Markdown }} />}
    </div>}
    {!!value.artifacts?.length && <ul className="chat-artifacts" aria-label="交付文件">
      {value.artifacts.map(artifact => <ArtifactCard key={artifact.id} artifact={artifact} />)}
    </ul>}
    {value.details}
    {!isUser && value.text && <ActionBarPrimitive.Root className="chat-message-actions">
      <ActionBarPrimitive.Copy aria-label="复制回复" title="复制回复"><Copy size={15} aria-hidden="true" /></ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>}
  </>;
  return <MessagePrimitive.Root className={isUser ? 'chat-message chat-message-user' : 'chat-message chat-message-assistant'}>
    {value.replyKind && <TaskReplyMark motion={motion} />}
    {isUser ? content : <div className="chat-reply-body">{content}</div>}
  </MessagePrimitive.Root>;
}

// A snapshot of a completed task can be revisited many times. Animate only a
// completion observed in this Task view, anchored to one reply for its duration.
function useReplyActivity(task: Task | undefined, messages: readonly ChatMessage[], awaitingRouting: boolean) {
  const taskId = task?.id;
  const version = task?.status === 'completed' ? completionVersion(task) : undefined;
  const latest = messages.at(-1);
  const answerId = latest?.replyKind === 'answer' ? latest.id : undefined;
  const previous = useRef<{ taskId?: string; version?: string; awaitingRouting: boolean }>(undefined);
  const [celebration, setCelebration] = useState<{ taskId: string; version: string; replyId?: string }>();
  useEffect(() => {
    const before = previous.current;
    previous.current = { taskId, version, awaitingRouting };
    if (!before || !taskId || !version) {
      setCelebration(undefined);
      return;
    }
    const justFinished = before.taskId === taskId ? before.version !== version : before.awaitingRouting;
    if (justFinished) setCelebration({ taskId, version, replyId: answerId });
    else if (before.taskId !== taskId) setCelebration(undefined);
  }, [taskId, version, answerId, awaitingRouting]);
  useEffect(() => {
    if (!celebration) return;
    const timer = window.setTimeout(() => setCelebration(undefined), 1350);
    return () => window.clearTimeout(timer);
  }, [celebration]);

  const question = messages.findLast(message => message.replyKind === 'open-question');
  if (question) return { motion: 'waiting', replyId: question.id } as const;
  if (task?.status === 'waiting_input' || task?.status === 'waiting_decision')
    return { motion: 'waiting', replyId: answerId } as const;
  if (task?.status === 'running') return { motion: 'running', replyId: answerId } as const;
  if (celebration && celebration.taskId === taskId && celebration.version === version)
    return { motion: 'completed', replyId: celebration.replyId } as const;
  return { motion: 'idle', replyId: undefined } as const;
}

function Welcome({ hasRunningTask, onShowObservations, focusComposer }: {
  hasRunningTask: boolean;
  onShowObservations?: () => void;
  focusComposer: () => void;
}) {
  return (
    <section id="empty-state" className="chat-welcome">
      <div className="welcome-emblem" aria-hidden="true"><WorkbenchMark working={hasRunningTask} /></div>
      <h2>有什么可以帮你？</h2>
      <div className="chat-suggestions">
        {suggestions.map(({ title, prompt, Icon }) => (
          <ThreadPrimitive.Suggestion key={title} prompt={prompt} send={false} onClick={focusComposer}>
            <Icon size={16} aria-hidden="true" />{title}
          </ThreadPrimitive.Suggestion>
        ))}
        {onShowObservations && (
          <button type="button" onClick={onShowObservations}>
            <CalendarClock size={16} aria-hidden="true" />设置主动观察
          </button>
        )}
      </div>
    </section>
  );
}

export function Chat({
  threadId,
  messages,
  task,
  hasRunningTask,
  onSend,
  busy = false,
  composerControls,
  empty,
  awaitingRouting = false,
  workerContent,
  onShowObservations,
}: ChatProps) {
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const byId = useMemo(() => new Map(messages.map(message => [message.id, message])), [messages]);
  const activity = useReplyActivity(workerContent ? undefined : task, messages, awaitingRouting);
  const onNew = async (message: AppendMessage) => {
    const text = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').trim();
    if (!text || inFlight.current) return;
    inFlight.current = true;
    setError('');
    try {
      await onSend(text);
    } catch (cause) {
      if (!runtime.thread.composer.getState().text) runtime.thread.composer.setText(text);
      setError(cause instanceof Error ? cause.message : '消息发送失败，请重试。');
    } finally {
      inFlight.current = false;
    }
  };
  const runtime = useExternalStoreRuntime({
    messages,
    convertMessage,
    isSendDisabled: busy,
    onNew,
  });
  useEffect(() => setError(''), [threadId]);

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="chat-thread">
        <ThreadPrimitive.Viewport
          id="task-detail"
          className={workerContent ? 'chat-viewport worker-view' : 'chat-viewport'}
          aria-label={workerContent ? '中控视角：Worker 过程' : 'Task 视角：任务对话'}
          autoScroll={!workerContent}
        >
          {workerContent}
          {!workerContent && !task && !messages.length && (empty ?? <Welcome hasRunningTask={hasRunningTask} onShowObservations={onShowObservations}
            focusComposer={() => composer.current?.focus({ preventScroll: true })} />)}
          {!workerContent && <div className="chat-messages">
            <ThreadPrimitive.Messages>
              {({ message }) => {
                const value = byId.get(message.id);
                return value ? <Message value={value} motion={activity.replyId === value.id ? activity.motion : 'idle'} /> : null;
              }}
            </ThreadPrimitive.Messages>
            {activity.motion !== 'idle' && !activity.replyId && <div className="chat-pending-reply">
              <TaskReplyMark motion={activity.motion} />
              <div className="chat-reply-body">{{
                running: '正在处理…', waiting: '等待答复', completed: '已完成',
              }[activity.motion]}</div>
            </div>}
            {awaitingRouting && <div className="chat-status" role="status"><Sparkles size={15} aria-hidden="true" />等待中控安排</div>}
          </div>}
          <ThreadPrimitive.ViewportFooter className="chat-footer">
            {!workerContent && <ThreadPrimitive.ScrollToBottom className="chat-scroll-bottom icon-button" aria-label="滚动到最新消息" title="滚动到最新消息">
              <ArrowDown size={17} aria-hidden="true" />
            </ThreadPrimitive.ScrollToBottom>}
            {error && <p className="chat-error" role="alert">{error}</p>}
            <ComposerPrimitive.Root id="message-form" className="chat-composer">
              <ComposerPrimitive.Input ref={composer} id="message-text" name="text" rows={1} aria-label="发送消息"
                placeholder={task ? '补充任务要求，或发送回复…' : '想交给 X-Agent 什么事？'} />
              <div className="chat-composer-actions">
                {composerControls && <div className="chat-composer-controls">{composerControls}</div>}
                <ComposerPrimitive.Send className="chat-send" aria-label="发送" title="发送">
                  <ArrowUp size={18} aria-hidden="true" />
                </ComposerPrimitive.Send>
              </div>
            </ComposerPrimitive.Root>
          </ThreadPrimitive.ViewportFooter>
        </ThreadPrimitive.Viewport>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
