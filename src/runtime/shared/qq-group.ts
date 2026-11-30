import type { MessageLocation } from '../../kernel/information/types.js';

/** 已核验的账号、群、发言者和指向关系，按本次收件时的事实记录。 */
export interface QqGroupContext {
  accountId: string;
  groupId: string;
  senderId: string;
  senderName?: string;
  senderIsOwner?: true;
  isFriend?: boolean;
  previouslyInteracted: boolean;
  mentionedSelf: boolean;
  repliedToSelf: boolean;
  mentionedIds: string[];
  quote?: { messageId: string; assistantText?: string };
}

const prefix = 'im-qq-group:';
export const qqGroupLocationId = (accountId: string, groupId: string, officialBot = false) =>
  prefix + (officialBot ? 'qqbot:' : '') + encodeURIComponent(accountId) + ':' + encodeURIComponent(groupId);
export const isQqGroupLocation = (location: MessageLocation | undefined) =>
  location?.kind === 'group' && location.id.startsWith(prefix);
