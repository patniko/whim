import React from 'react';
import { Paperclip } from 'lucide-react';
import type { ChatAttachment } from '../../../shared/chat-types';

interface UserBubbleProps {
  content: string;
  timestamp: string;
  attachments?: ChatAttachment[];
}

export function UserBubble({ content, timestamp, attachments }: UserBubbleProps) {
  const time = new Date(timestamp).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

  return (
    <div className="chat-user-bubble">
      <div className="chat-user-content">{content}</div>
      {attachments && attachments.length > 0 && (
        <div className="chat-attachment-chips">
          {attachments.map(attachment => (
            <span key={attachment.path} className="chat-attachment-chip" title={attachment.path}>
              <Paperclip size={11} aria-hidden /> <span className="chat-chip-name">{attachment.name}</span>
            </span>
          ))}
        </div>
      )}
      <div className="chat-message-time">{time}</div>
    </div>
  );
}
