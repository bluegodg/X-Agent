import type { RuntimeConfig } from '../../config.js';
import type { DirectImRoutes } from './direct-im.js';
import type { FeishuDirectAdapter as FeishuChannel } from './feishu.js';
import { OneBotDirectAdapter } from './onebot.js';
import { QqBotAdapter } from './qqbot.js';

export async function directChannels(
  config: Pick<RuntimeConfig, 'feishu' | 'onebot' | 'qqbot'>, routes: DirectImRoutes, reconnect: () => void,
) {
  const { feishu: app, onebot: bridge, qqbot: bot } = config;
  let feishu: FeishuChannel | undefined;
  if (app) {
    const { FeishuDirectAdapter } = await import('./feishu.js');
    feishu = new FeishuDirectAdapter(app, message => routes.receive('feishu', app.appId, message));
    routes.bind('feishu', app.appId, feishu);
  }
  const onebot = bridge && new OneBotDirectAdapter(bridge,
    message => routes.receive('onebot', bridge.selfId, message), reconnect);
  if (onebot && bridge) routes.bind('onebot', bridge.selfId, onebot);
  const qqbot = bot && new QqBotAdapter(bot, message => routes.receive('qqbot', bot.appId, message),
    (contact, friend, at) => routes.updateQqFriendship(bot.appId, contact, friend, at));
  if (qqbot && bot) routes.bind('qqbot', bot.appId, qqbot);
  return {
    onebot, qqbot,
    start: async () => {
      if (bot?.transport === 'websocket') qqbot?.start(routes.qqGatewaySession(bot.appId));
      await feishu?.start();
    },
    close: async () => { onebot?.close(); await Promise.all([qqbot?.close(), feishu?.close()]); },
  };
}
