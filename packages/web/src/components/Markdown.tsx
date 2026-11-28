import { memo, useId, type ComponentProps } from "react";
import { IssueKey } from "@watchtower/contract";
import ReactMarkdown, { type Components } from "react-markdown";
import { Link } from "react-router";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { issueUrl } from "./IssueLink.tsx";
import { useScrollBox } from "./scrollBox.ts";
import { useIssuePath } from "../issueTitles.tsx";

const schemes = new Set(["http:", "https:", "mailto:"]);
// The URL of a Linear issue of the workspace, without the key.
const issuePrefix = issueUrl("");
const issueKey = /^([A-Za-z][A-Za-z0-9]*-\d+)(?:[/?#]|$)/;

// The key of a Linear issue URL of the workspace, or null for every other URL.
// The issue page does not accept a key such as "wt-7", so its URL stays a link to Linear.
function linearIssue(href: string): string | null {
  if (!href.startsWith(issuePrefix)) return null;
  const key = issueKey.exec(href.slice(issuePrefix.length))?.[1];
  return key && IssueKey.safeParse(key).success ? key : null;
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
  if (issue) return <IssuePageLink issue={issue}>{children}</IssuePageLink>;
  if (!href || !allowed(href)) return <>{children}</>;
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function IssuePageLink({ issue, children }: { issue: string; children: ComponentProps<"a">["children"] }) {
  return <Link to={useIssuePath(issue)}>{children}</Link>;
}

// A wide table scrolls in its own box, so the page does not scroll to the side.
function MessageTable({ children }: ComponentProps<"table">) {
  const box = useScrollBox<HTMLDivElement>("Table");
  return (
    <div className="markdown-table" {...box}>
      <table>{children}</table>
    </div>
  );
}

// A code block scrolls to the side.
function CodeBlock({ children }: ComponentProps<"pre">) {
  const box = useScrollBox<HTMLPreElement>("Code");
  return <pre {...box}>{children}</pre>;
}

const components: Components = {
  a: ({ href, children }) => <MessageLink href={href}>{children}</MessageLink>,
  // An image shows as a link to it, so that the page loads no file from a URL in the text.
  // react-markdown removes a URL with a different scheme. An image with no alt text and no URL shows as "image".
  img: ({ src, alt }) => (
    <MessageLink href={typeof src === "string" ? src : undefined}>{alt || src || "image"}</MessageLink>
  ),
  table: ({ children }) => <MessageTable>{children}</MessageTable>,
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

type Node = {
  type: string;
  depth?: number;
  value?: string;
  url?: string;
  alt?: string | null;
  identifier?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
};

// The nodes that can hold a block of HTML.
const blockParents = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

// Raw HTML in the text becomes a text node, so it shows as the characters that the agent wrote.
// react-markdown also shows raw HTML as text. This step stays, so that a plugin that a later change
// adds cannot put raw HTML into the page. It runs before remark-breaks, so the text keeps its line breaks.
// A block of HTML becomes a paragraph.
function htmlAsText() {
  const walk = (node: Node) => {
    if (!node.children) return node;
    node.children = node.children.map((child) => {
      if (child.type !== "html") return walk(child);
      const text = { type: "text", value: child.value };
      return blockParents.has(node.type) ? { type: "paragraph", children: [text] } : text;
    });
    return node;
  };
  return walk;
}

// The headings of a text start at top: its highest Markdown level becomes top, and the others keep their steps
// from it. A heading goes at most one level below the one before it, so the levels have no gap. Level 6 is the lowest.
// For example, with top 3, "# A" then "### B" gives h3 then h4.
// The footnotes show at the end, in the order of their first reference, so their headings count in that order.
// A footnote with no reference does not show, so its headings do not count.
function headingLevels({ top }: { top: number }) {
  return (tree: Node) => {
    const headings: Node[] = [];
    const notes = new Map<string, Node>();
    const order: string[] = [];
    const walk = (node: Node) => {
      if (node.type === "heading") headings.push(node);
      if (node.type === "footnoteDefinition") {
        if (node.identifier !== undefined && !notes.has(node.identifier)) notes.set(node.identifier, node);
        return;
      }
      if (node.type === "footnoteReference" && node.identifier !== undefined && !order.includes(node.identifier))
        order.push(node.identifier);
      node.children?.forEach(walk);
    };
    walk(tree);
    // A footnote can refer to a footnote, so the order grows in the loop.
    for (let at = 0; at < order.length; at++) notes.get(order[at]!)?.children?.forEach(walk);
    const highest = Math.min(...headings.map((h) => h.depth ?? 1));
    let before = top - 1;
    for (const heading of headings) {
      before = Math.min((heading.depth ?? 1) - highest + top, before + 1, 6);
      heading.depth = before;
    }
  };
}

function textOf(node: Node): string {
  return node.value ?? node.alt ?? node.children?.map(textOf).join("") ?? "";
}

// A link cannot hold a link. An image in a link becomes its alt text, or its URL when it has no alt text.
// A link with no text shows its URL. The URL of a reference link or of an image reference is the URL
// of its definition.
function linkText() {
  const definitions = new Map<string, string>();
  const urlOf = (node: Node) => (node.type.endsWith("Reference") ? definitions.get(node.identifier ?? "") : node.url);
  const asText = (node: Node): Node => {
    if (node.type === "image" || node.type === "imageReference")
      return { type: "text", value: node.alt || urlOf(node) || node.identifier || "" };
    return node.children ? { ...node, children: node.children.map(asText) } : node;
  };
  const define = (node: Node) => {
    if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    node.children?.forEach(define);
  };
  const walk = (node: Node) => {
    if (node.type === "link" || node.type === "linkReference") {
      node.children = node.children?.map(asText);
      const url = urlOf(node);
      if (url && textOf(node) === "") node.children = [{ type: "text", value: url }];
    }
    node.children?.forEach(walk);
  };
  return (tree: Node) => {
    define(tree);
    walk(tree);
  };
}

// The footnote label keeps its id, with the prefix of the message. Two messages then have no id in common.
// A footnote has no back link: it cannot go to the reference, as a link with no scheme shows as text.
// The space before the back link goes too, so the note text has no space at its end.
function footnotes(prefix: string) {
  return () => {
    const walk = (node: Node) => {
      if (node.properties?.id === "footnote-label") node.properties.id = `${prefix}footnote-label`;
      if (node.children?.some(isBackLink)) {
        node.children = node.children.filter((child) => !isBackLink(child));
        trimEnd(node.children);
      }
      node.children?.forEach(walk);
    };
    return walk;
  };
}

function isBackLink(node: Node): boolean {
  return node.properties?.dataFootnoteBackref !== undefined;
}

// Removes the white space at the end of a list of nodes.
function trimEnd(nodes: Node[]) {
  for (let last = nodes.at(-1); last?.type === "text"; last = nodes.at(-1)) {
    last.value = last.value?.trimEnd();
    if (last.value) return;
    nodes.pop();
  }
}

// Raw HTML in the text stays text: no element from the text goes into the page.
// remark-breaks shows a single line break as a line break.
// A single tilde does not strike through text, so a path such as ~/repo stays as it is.
// The footnotes of a message have ids with the prefix of the message. The footnote label is not a heading.
// The chat shows again at each load. A message with the same text is not parsed again.
// top: the level of the first heading of the text, one below the heading above the text. The default is below the
// page title (h1) and the card title (h2).
export const Markdown = memo(function Markdown({ text, top = 3 }: { text: string; top?: number }) {
  const prefix = `${useId()}-`;
  return (
    <div className="message-markdown">
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { singleTilde: false }], htmlAsText, [headingLevels, { top }], remarkBreaks, linkText]}
        rehypePlugins={[footnotes(prefix)]}
        remarkRehypeOptions={{
          clobberPrefix: prefix,
          footnoteLabelTagName: "p",
          footnoteLabelProperties: { className: ["visually-hidden"] },
        }}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});
