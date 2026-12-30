import React from 'react';
import Markdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Links between spaces are `whim://` addresses, which the default filter would empty. */
const keepWhimLinks = (url: string) => (url.startsWith('whim://') ? url : defaultUrlTransform(url));

export default function FormattedMarkdown(props: React.ComponentProps<typeof Markdown>) {
  return <Markdown {...props} remarkPlugins={[remarkGfm]} urlTransform={keepWhimLinks} />;
}
