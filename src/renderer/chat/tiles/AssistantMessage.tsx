import React, { memo } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

interface AssistantMessageProps {
  content: string;
  isStreaming: boolean;
}

const components: Components = {
  // Addresses that aren't safe to open arrive without an href.
  a: ({ href, children }) => href
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <span>{children}</span>,
  // Loading a picture tells its server about it. A page an agent was led to could
  // use that to send out what the agent knows, so the user has to ask for it.
  img: ({ src, alt }) => typeof src === 'string' && src
    ? <a href={src} target="_blank" rel="noopener noreferrer">{alt || src}</a>
    : <span>{alt}</span>,
  table: ({ children }) => <div className="chat-table"><table>{children}</table></div>,
};

export const AssistantMessage = memo(function AssistantMessage({ content, isStreaming }: AssistantMessageProps) {
  return (
    <div className="chat-assistant-message">
      <div className="chat-assistant-content">
        <Markdown remarkPlugins={[remarkGfm]} components={components}>{content}</Markdown>
        {isStreaming && <span className="streaming-cursor" aria-hidden="true">▌</span>}
      </div>
    </div>
  );
});
