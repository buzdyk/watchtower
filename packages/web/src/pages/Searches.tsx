import { useId } from "react";
import type { Search } from "@watchtower/contract";
import { formatDate } from "../time.ts";

// The searches of the web of a watch, oldest first. The search agent wrote each summary and overview, and nobody
// checked them, so each card says so. The text is plain: it does not go through Markdown.
export function SearchList({ searches }: { searches: Search[] }) {
  if (searches.length === 0) return <p className="state">No searches yet.</p>;
  return (
    <ol className="stack" aria-label="Searches">
      {searches.map((search) => (
        <li key={search.id}>
          <SearchCard search={search} />
        </li>
      ))}
    </ol>
  );
}

// The contract checks only the URL of a source. A fetched URL is a link only when it is http or https.
const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

function SearchCard({ search }: { search: Search }) {
  const id = useId();
  return (
    <article className="card" aria-labelledby={`${id}-title`}>
      <p className="card-meta">
        <span className={`badge badge-${search.status}`}>{search.status}</span>
        <span className="badge badge-unchecked">From the web: not checked</span>
        <time dateTime={search.createdAt}>{formatDate(search.createdAt)}</time>
      </p>
      <h2 id={`${id}-title`} className="card-title">
        {search.question}
      </h2>
      {search.summary !== null && <p className="run-summary">{search.summary}</p>}
      {search.error !== null && <p className="run-error">{search.error}</p>}
      {search.sources.length > 0 && (
        <section aria-label="Sources">
          <h3>Sources</h3>
          <ul className="search-sources">
            {search.sources.map((source, i) => (
              <li key={i}>
                <a href={source.url} target="_blank" rel="noreferrer">
                  {source.title || source.url}
                </a>
                {source.overview && <p className="run-summary">{source.overview}</p>}
              </li>
            ))}
          </ul>
        </section>
      )}
      <details className="subagent">
        <summary>
          {search.queries.length} {search.queries.length === 1 ? "query" : "queries"}, {search.fetched.length} fetched{" "}
          {search.fetched.length === 1 ? "URL" : "URLs"}
        </summary>
        <h3>Queries</h3>
        {search.queries.length === 0 ? (
          <p className="state">No queries.</p>
        ) : (
          <ul>
            {search.queries.map((query, i) => (
              <li key={i}>{query}</li>
            ))}
          </ul>
        )}
        <h3>Fetched</h3>
        {search.fetched.length === 0 ? (
          <p className="state">No URLs.</p>
        ) : (
          <ul className="search-fetched">
            {search.fetched.map((url, i) => (
              <li key={i}>
                {isWebUrl(url) ? (
                  <a href={url} target="_blank" rel="noreferrer">
                    {url}
                  </a>
                ) : (
                  url
                )}
              </li>
            ))}
          </ul>
        )}
      </details>
    </article>
  );
}
