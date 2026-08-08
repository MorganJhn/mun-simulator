import type { ProviderMessage } from './types.js';

export function serializeMessages(messages: ProviderMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    if (message.role === 'assistant' && message.toolCalls?.length) return { role: 'assistant', content: message.content || null, tool_calls: message.toolCalls.map((tool) => ({ id: tool.id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } })) };
    if (message.role === 'tool') return { role: 'tool', ...(message.toolCallId ? { tool_call_id: message.toolCallId } : {}), content: message.content };
    return { role: message.role, content: message.content };
  });
}
