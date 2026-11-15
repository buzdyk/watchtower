// True when the wait has passed since last. A last time in the future means that the clock stepped back,
// and then the wait has passed.
export function waited(now: number, last: number, wait: number): boolean {
  const since = now - last;
  return since < 0 || since >= wait;
}
