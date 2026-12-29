import React, { memo, useMemo } from 'react';
import { Check, Info, MessageCircle, Square, TriangleAlert } from 'lucide-react';
import type { ChatMessage, ElicitationFieldValue, ToolCallMessage } from '../../shared/chat-types';
import { SUBAGENT_ROW } from './chat-events';
import { UserBubble } from './tiles/UserBubble';
import { AssistantMessage } from './tiles/AssistantMessage';
import { ToolTile } from './tiles/ToolTile';
import { SubagentTile } from './tiles/SubagentTile';
import { ReasoningTile } from './tiles/ReasoningTile';
import { ApprovalTile } from './tiles/ApprovalTile';
import { UserInputTile } from './tiles/UserInputTile';
import { ElicitationTile } from './tiles/ElicitationTile';
import { SandboxBlockTile } from './tiles/SandboxBlockTile';
import { TranscriptWindow } from './TranscriptWindow';
import type { ChatHistoryPaging } from './transcript-layout';

interface MessageListProps {
  messages: ChatMessage[];
  /** Shown while there is nothing to read. */
  emptyText: string;
  onApprovalRespond: (requestId: string, approved: boolean) => void;
  onUserInputRespond: (requestId: string, answer: string, wasFreeform: boolean) => void;
  onElicitationRespond: (requestId: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, ElicitationFieldValue>) => void;
  onSandboxResolve: (
    agentId: string,
    requestId: string,
    decision: 'allow-once' | 'allow-for-session' | 'disable',
  ) => void;
  onEditSandboxConfig?: (personaHandle: string) => void;
  parentAgentId?: string;
  onOpenSubagentDetail?: (agentId: string) => void;
  historyPaging?: ChatHistoryPaging;
}

const EVENT_ICONS = { error: TriangleAlert, completed: Check, stopped: Square, info: Info };

export const MessageList = memo(function MessageList({ messages, emptyText, historyPaging, ...handlers }: MessageListProps) {
  // A question has its own row while it is being asked. Saved history only has the tool call behind it.
  const visibleMessages = useMemo(() => {
    const asked = new Set(messages.map(message => message.type === 'user_input' ? message.question : undefined));
    return messages.filter(message => message.type !== 'tool_call' || message.toolName !== 'ask_user' ||
      (message.completed && !asked.has(String(message.args.question))));
  }, [messages]);
  if (visibleMessages.length === 0 && !historyPaging?.hasOlder) {
    return (
      <div className="chat-messages">
        <div className="chat-empty-state">
          <MessageCircle className="chat-empty-icon" size={32} strokeWidth={1.5} aria-hidden />
          <span>{emptyText}</span>
        </div>
      </div>
    );
  }

  return (
    <TranscriptWindow messages={visibleMessages} historyPaging={historyPaging}>
      {message => <MessageRow message={message} {...handlers} />}
    </TranscriptWindow>
  );
});

type RowProps = Omit<MessageListProps, 'messages' | 'emptyText' | 'historyPaging'>;

const MessageRow = memo(function MessageRow({
  message: msg, onApprovalRespond, onUserInputRespond, onElicitationRespond, onSandboxResolve,
  onEditSandboxConfig, parentAgentId, onOpenSubagentDetail,
}: RowProps & { message: ChatMessage }) {
  switch (msg.type) {
    case 'user':
      return <UserBubble content={msg.content} timestamp={msg.timestamp} attachments={msg.attachments} />;
    case 'assistant':
      return <AssistantMessage content={msg.content} isStreaming={msg.isStreaming} />;
    case 'tool_call':
      if (msg.toolName === SUBAGENT_ROW) {
        return (
          <SubagentTile
            parentAgentId={parentAgentId ?? ''}
            agentId={msg.args.agentId as string | undefined}
            name={String(msg.args.displayName || msg.args.name || '')}
            description={String(msg.args.description || '')}
            agentType={String(msg.args.agentType || '')}
            startedAt={msg.timestamp}
            completed={msg.completed}
            success={msg.success}
            error={msg.error}
            durationMs={msg.args.durationMs as number | undefined}
            model={msg.args.model as string | undefined}
            totalTokens={msg.args.totalTokens as number | undefined}
            totalToolCalls={msg.args.totalToolCalls as number | undefined}
            onOpenDetail={onOpenSubagentDetail}
          />
        );
      }
      if (msg.toolName === 'ask_user') {
        return <UserInputTile requestId="" question={String(msg.args.question ?? '')} responded
          answer={savedAnswer(msg)} onRespond={onUserInputRespond} />;
      }
      return (
        <ToolTile
          toolName={msg.toolName}
          args={msg.args}
          result={msg.result}
          completed={msg.completed}
          success={msg.success}
          error={msg.error}
        />
      );
    case 'reasoning':
      return <ReasoningTile content={msg.content} isStreaming={msg.isStreaming} />;
    case 'approval':
      return <ApprovalTile {...msg} onRespond={onApprovalRespond} />;
    case 'session_event': {
      const Icon = EVENT_ICONS[msg.eventType];
      return <div className={`chat-session-event ${msg.eventType}`}><Icon size={12} aria-hidden /> {msg.message}</div>;
    }
    case 'user_input':
      return <UserInputTile {...msg} onRespond={onUserInputRespond} />;
    case 'elicitation':
      return <ElicitationTile {...msg} onRespond={onElicitationRespond} />;
    case 'sandbox_block':
      return <SandboxBlockTile {...msg} onResolve={onSandboxResolve} onEditSandboxConfig={onEditSandboxConfig} />;
    default:
      return null;
  }
});

/** The answer inside what the ask_user tool told the model. See src/main/tools/ask-user.ts. */
function savedAnswer(call: ToolCallMessage): string | undefined {
  if (!call.success) return undefined;
  return call.result === 'User skipped question' ? '' : (call.result ?? '').replace(/^User (?:responded|selected): /, '');
}
