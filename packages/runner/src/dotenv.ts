// The value of key in the text of a .env, read with the rules of env_of in the Makefile: the last line of the key wins,
// a line can start with spaces and export, = or : with spaces around it is between the key and the value, and spaces
// and a CR at the end are not part of the value. A quoted value ends at its closing quote, and a # in the quotes stays.
// In a value without quotes, a comment starts at a space and #. Escapes and ${OTHER} are not parsed. The spaces at the
// two ends of the value also go. null when no line has the key, or the value of the last line is empty.
export function envValue(text: string, key: string): string | null {
  const start = new RegExp(`^\\s*(?:export\\s+)?${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[=:]\\s*`);
  const line = text
    .split("\n")
    .flatMap((l) => {
      const match = start.exec(l);
      return match ? [l.slice(match[0].length)] : [];
    })
    .at(-1);
  if (line === undefined) return null;
  let value = line.replace(/\s+$/, "");
  if (!/^["']/.test(value)) value = value.replace(/ #.*/s, "");
  value = value.replace(/\s+$/, "").replace(/^"([^"]*)".*|^'([^']*)'.*/s, (_, d, s) => d ?? s);
  return value.trim() || null;
}
