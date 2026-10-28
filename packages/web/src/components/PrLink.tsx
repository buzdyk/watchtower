// The pull request of a watch, as #<number>. A URL with no PR number shows as it is.
export function prText(url: string): string {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  return number ? `#${number}` : url;
}

export function PrLink({ url }: { url: string }) {
  const text = prText(url);
  return (
    <a href={url} target="_blank" rel="noreferrer" aria-label={`Pull request ${text}`}>
      {text}
    </a>
  );
}
