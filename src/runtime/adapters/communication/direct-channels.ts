import type { RuntimeConfig } from '../../config.js';
import type { DirectImRoutes } from './direct-im.js';
import type { FeishuDirectAdapter as FeishuChannel } from './feishu.js';
import { OneBotDirectAdapter } from './onebot.js';

export async function directChannels(
  config: Pick<RuntimeConfig, 'feishu' | 'onebot'>, routes: DirectImRoutes, reconnect: () => void,
) {
  const { feishu: app, onebot: bridge } = config;
  let feishu: FeishuChannel | undefined;
  if (app) {
    const { FeishuDirectAdapter } = await import('./feishu.js');
    feishu = new FeishuDirectAdapter(app, message => routes.receive('feishu', app.appId, message));
    routes.bind('feishu', app.appId, feishu);
  }
  const onebot = bridge && new OneBotDirectAdapter(bridge,
    message => routes.receive('onebot', bridge.selfId, message), reconnect);
  if (onebot && bridge) routes.bind('onebot', bridge.selfId, onebot);
  return {
    onebot,
    start: async () => { await feishu?.start(); },
    close: async () => { onebot?.close(); await feishu?.close(); },
  };
}
