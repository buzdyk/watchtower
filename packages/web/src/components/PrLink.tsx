// The pull request of a watch, as #<number>. A URL with no PR number shows as it is.
export function PrLink({ url }: { url: string }) {
  const number = /\/pull\/(\d+)/.exec(url)?.[1];
  const text = number ? `#${number}` : url;
  return (
    <a href={url} target="_blank" rel="noreferrer" aria-label={`Pull request ${text}`}>
      {text}
    </a>
  );
}
