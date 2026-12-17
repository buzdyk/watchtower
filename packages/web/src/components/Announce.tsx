import { useEffect, useRef, useState } from "react";

type Added<T> = {
  // The new items of the last list that added items.
  items: T[];
  // The length of that list.
  count: number;
  // One more for each list with new items. A new key makes a new node in the status, so a screen reader
  // reads the text also when it is the same as before.
  seq: number;
};

// The items that a load added to a list: the IDs that no earlier list on the page had. The first list adds
// nothing, so a page that opens announces nothing. The caller gives no list while its data is the saved data of an
// earlier mount (loaded() of useLive.ts): the first list is then the first load, as on a first mount. A list that does not change keeps the state as it is.
// A list that changes and adds nothing, for example a list that loses an item, clears the items and keeps seq:
// the old text is not true now. A screen reader does not read the removal of text.
export function useAdded<T>(list: readonly T[] | undefined, idOf: (item: T) => string): Added<T> {
  const seen = useRef<Set<string> | null>(null);
  const [added, setAdded] = useState<Added<T>>({ items: [], count: 0, seq: 0 });
  const latest = useRef({ list, idOf });
  // This effect runs before the one below, so that one reads the list of this render.
  useEffect(() => {
    latest.current = { list, idOf };
  });
  const key = list?.map(idOf).join("\n");
  useEffect(() => {
    const { list, idOf } = latest.current;
    if (!list) return;
    const ids = list.map(idOf);
    if (seen.current === null) {
      seen.current = new Set(ids);
      return;
    }
    const known = seen.current;
    const items = list.filter((item) => !known.has(idOf(item)));
    for (const id of ids) known.add(id);
    if (items.length > 0) setAdded((prev) => ({ items, count: list.length, seq: prev.seq + 1 }));
    else setAdded((prev) => (prev.items.length === 0 ? prev : { items: [], count: list.length, seq: prev.seq }));
  }, [key]);
  return added;
}

type NewCountProps<T> = {
  list: readonly T[] | undefined;
  one: string;
  many: string;
  // The word for the status of the items in the list, as the page shows it. Open when not given.
  status?: string;
  // The words after the count, for one item and for many, when the status does not go before the noun. The label of
  // the status keeps `many`.
  words?: [one: string, many: string];
};

// A polite status that says the new count of an open list when a load adds an item to it, for example
// "3 open sightings, 1 new." or "2 unfiled extractions, 1 new.". The status is in the page before the first
// load, so a screen reader reads it when its text changes.
export function NewCount<T extends { id: string }>({ list, one, many, status = "open", words }: NewCountProps<T>) {
  const { items, count, seq } = useAdded(list, (item) => item.id);
  const counted = words ? words[count === 1 ? 0 : 1] : `${status} ${count === 1 ? one : many}`;
  return (
    <p className="visually-hidden" role="status" aria-label={`New ${many}`}>
      {items.length > 0 && <span key={seq}>{`${count} ${counted}, ${items.length} new.`}</span>}
    </p>
  );
}
