/** Native journals retain the real tool name, including its MCP server namespace. */
export function isWorkerTool(name: unknown, tool: string): boolean {
  return name === `mcp__x_agent__${tool}` || name === tool || name === `x_agent_${tool}`;
}

/** Relate a successful native tool receipt to the precise reply committed by the Host. */
export function readyReceiptReplyId(receipt: {
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  details?: Record<string, unknown>;
}): string | undefined {
  if (receipt.isError !== false || !isWorkerTool(receipt.toolName, 'report')) return;
  if (receipt.toolName === 'mcp__x_agent__report') {
    const id = receipt.details?.['x-agent/replyId'];
    return typeof id === 'string' && id.length > 0 ? id : undefined;
  }
  return receipt.toolCallId;
}
