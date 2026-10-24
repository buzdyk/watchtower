// The sections that a spec must have. Each needs a "## <name>" heading and some text below it.
export const SPEC_SECTIONS = ["What", "Scope", "Done when", "Open"] as const;

// Returns the problems with the spec, or an empty list when the spec is good.
// The order of the sections is free. Extra sections and "###" sub-headings are allowed.
export function checkSpec(spec: string): string[] {
  const sections = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const line of spec.split("\n")) {
    const heading = /^(#{1,2})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      const name = heading[2]!.toLowerCase();
      current = heading[1] === "##" && !sections.has(name) ? [] : null;
      if (current) sections.set(name, current);
    } else if (current && line.trim()) {
      current.push(line);
    }
  }
  return SPEC_SECTIONS.flatMap((name) => {
    const body = sections.get(name.toLowerCase());
    if (!body) return [`The spec has no "## ${name}" section.`];
    if (!body.length) return [`The "## ${name}" section is empty.`];
    return [];
  });
}
