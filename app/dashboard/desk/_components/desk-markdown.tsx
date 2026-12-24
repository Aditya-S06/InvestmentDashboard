'use client';

import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

const plugins = [remarkGfm];
const components: Components = {
  h1: ({ children }) => <h3 className="mb-3 mt-6 text-lg font-semibold first:mt-0">{children}</h3>,
  h2: ({ children }) => <h3 className="mb-2 mt-5 text-base font-semibold first:mt-0">{children}</h3>,
  h3: ({ children }) => <h4 className="mb-2 mt-4 font-semibold first:mt-0">{children}</h4>,
  p: ({ children }) => <p className="mb-3 last:mb-0">{children}</p>,
  ul: ({ children }) => <ul className="mb-3 list-disc space-y-1 pl-5">{children}</ul>,
  ol: ({ children, start }) => <ol start={start} className="mb-3 list-decimal space-y-1 pl-5">{children}</ol>,
  blockquote: ({ children }) => <blockquote className="my-4 border-l-2 border-emerald-500/40 pl-4 text-muted-foreground">{children}</blockquote>,
  pre: ({ children }) => <pre className="my-3 overflow-x-auto rounded-lg border border-border bg-secondary p-3 text-xs [&_code]:bg-transparent [&_code]:p-0">{children}</pre>,
  code: ({ children }) => <code className="rounded bg-secondary px-1 py-0.5 font-mono text-[0.9em]">{children}</code>,
  table: ({ children }) => <div className="my-4 overflow-x-auto rounded-lg border border-border" tabIndex={0} role="region" aria-label="Analysis table"><table className="w-full border-collapse text-left text-xs">{children}</table></div>,
  thead: ({ children }) => <thead className="bg-secondary">{children}</thead>,
  th: ({ children }) => <th className="border-b border-border px-3 py-2 font-semibold">{children}</th>,
  td: ({ children }) => <td className="border-b border-border px-3 py-2 align-top">{children}</td>,
  hr: () => <hr className="my-5 border-border" />,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href)
    ? <a href={href} target="_blank" rel="noopener noreferrer" className="text-emerald-600 underline decoration-emerald-500/40 underline-offset-4 dark:text-emerald-400">{children}</a>
    : <span>{children}</span>,
  // Model output must not fetch remote images or render raw HTML.
  img: ({ alt }) => alt ? <span className="text-muted-foreground">{alt}</span> : null,
};

export const DeskMarkdown = memo(function DeskMarkdown({ content }: { content: string }) {
  return <div className="min-w-0 break-words text-sm leading-7 text-foreground [overflow-wrap:anywhere]">
    <ReactMarkdown skipHtml remarkPlugins={plugins} components={components}>{content}</ReactMarkdown>
  </div>;
});
