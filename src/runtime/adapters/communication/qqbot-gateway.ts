import { setTimeout as delay } from 'node:timers/promises';
import {
  GatewayConnection, type GatewayConnectionOptions, type PersistedSession, type SessionPersistencePort,
} from '@tencent-connect/qqbot-nodejs/protocol';

type GatewayAccess = Pick<GatewayConnectionOptions, 'account' | 'getAccessToken' | 'clearTokenCache' | 'getGatewayUrl'>;

/** 腾讯负责鉴权、心跳和重连。收件提交后才保存对应的续传位置。 */
export async function runQqBotGateway(access: GatewayAccess, session: SessionPersistencePort,
  dispatch: (type: string, data: unknown) => boolean, signal: AbortSignal) {
  while (!signal.aborted) {
    const storageFailure = new AbortController();
    const connectionSignal = AbortSignal.any([signal, storageFailure.signal]);
    let pending: PersistedSession | undefined;
    const retryFromStorage = () => {
      console.error('QQ 网关收件或续传位置未能保存，将从上次已保存的位置重连。');
      storageFailure.abort();
    };
    const commit = (work?: () => void) => {
      if (connectionSignal.aborted) return;
      try {
        work?.();
        if (pending) session.save(pending);
        pending = undefined;
      } catch { retryFromStorage(); }
    };
    const receive = (type: string, data: unknown) => commit(() => {
      if (!dispatch(type, data)) console.warn('QQ 网关忽略了一条格式无效的事件。');
    });
    const gateway = new GatewayConnection({
      ...access, abortSignal: connectionSignal, intents: 1 << 25, // GROUP_AND_C2C，包括好友关系事件。
      session: {
        load: () => {
          try { return session.load(); }
          catch (error) { retryFromStorage(); throw error; }
        },
        // SDK 在分派当前事件之前调用 save。此时的序号只能暂存。
        save: position => { pending = position; },
        clear: () => { pending = undefined; commit(() => session.clear()); },
      },
      onMessage: message => receive(message.rawEventType, message.raw),
      onRawEvent: receive,
      onReady: () => { commit(); if (!connectionSignal.aborted) console.info('QQ 官方机器人 WebSocket 已就绪。'); },
      onResumed: () => { commit(); if (!connectionSignal.aborted) console.info('QQ 官方机器人 WebSocket 已续接。'); },
      onError: () => console.warn('QQ 官方机器人 WebSocket 连接异常，正在等待 SDK 重连。'),
      onDisconnected: event => {
        if (event.willReconnect) console.warn('QQ 官方机器人 WebSocket 断线，正在重连。关闭码', event.code);
      },
    });
    await gateway.start();
    if (!storageFailure.signal.aborted || signal.aborted) return;
    // SDK 已经领取了失败事件的序号，重新创建连接才会读取持久化的续传位置。
    await delay(1_000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
  }
}
