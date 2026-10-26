import type { ComponentProps } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import { Link } from "react-router";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { issueUrl } from "./IssueLink.tsx";

const schemes = new Set(["http:", "https:", "mailto:"]);
// The URL of a Linear issue of the workspace, without the key.
const issuePrefix = issueUrl("");
const issueKey = /^([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#]|$)/;

// The key of a Linear issue URL of the workspace, or null for every other URL.
function linearIssue(href: string): string | null {
  if (!href.startsWith(issuePrefix)) return null;
  return issueKey.exec(href.slice(issuePrefix.length))?.[1] ?? null;
}

function allowed(href: string): boolean {
  try {
    return schemes.has(new URL(href).protocol);
  } catch {
    return false;
  }
}

// A link to a Linear issue goes to the issue page of Watch Tower. An http, https or mailto link
// opens in a new tab. A link with a different scheme, or with no scheme, shows as text.
function MessageLink({ href, children }: ComponentProps<"a">) {
  const issue = href ? linearIssue(href) : null;
  if (issue) return <Link to={`/issues/${encodeURIComponent(issue)}`}>{children}</Link>;
  if (!href || !allowed(href)) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

// A wide table scrolls in its own box, so the page does not scroll to the side.
function MessageTable({ children }: ComponentProps<"table">) {
  return (
    <div className="markdown-table">
      <table>{children}</table>
    </div>
  );
}

// An image shows as a link to it, so that the page loads no file from a URL in the text.
const components: Components = {
  a: ({ href, children }) => <MessageLink href={href}>{children}</MessageLink>,
  img: ({ src, alt }) => <MessageLink href={typeof src === "string" ? src : undefined}>{alt || src}</MessageLink>,
  table: ({ children }) => <MessageTable>{children}</MessageTable>,
};

type Node = { type: string; value?: string; children?: Node[] };

// Raw HTML in the text becomes a text node, so it shows as the characters that the agent wrote.
function htmlAsText() {
  const walk = (node: Node) => {
    if (node.type === "html") node.type = "text";
    node.children?.forEach(walk);
  };
  return walk;
}

// Raw HTML in the text stays text: no element from the text goes into the page.
// remark-breaks keeps a single line break, as the plain text did.
export function Markdown({ text }: { text: string }) {
  return (
    <div className="message-markdown">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks, htmlAsText]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
