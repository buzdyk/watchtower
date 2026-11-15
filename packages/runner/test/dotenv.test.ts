import { describe, expect, it } from "vitest";
import { envValue } from "../src/dotenv.ts";

// The cases of the env_of block of test/make.sh, plus KEY= and KEY='x' with a CR: each gives the lines of a .env and
// the value of KEY. KEY=" x " differs: envValue also trims the spaces in the quotes.
const CASES: [string, string[], string | null][] = [
  ["KEY=x is x", ["KEY=x"], "x"],
  ["export KEY=x is x", ["export KEY=x"], "x"],
  ["KEY = x with spaces at the start is x", ["  KEY = x"], "x"],
  ["a tab and KEY=x is x", ["\tKEY=x"], "x"],
  ["KEY: x is x", ["KEY: x"], "x"],
  ['KEY="x" is x', ['KEY="x"'], "x"],
  ["KEY='x' is x", ["KEY='x'"], "x"],
  ['export KEY = "x" is x', ['export KEY = "x"'], "x"],
  ["KEY=x and a space is x", ["KEY=x "], "x"],
  ['KEY="x" and a CR is x', ['KEY="x"\r'], "x"],
  ["KEY=x # c and a CR is x", ["KEY=x # c\r"], "x"],
  ['KEY="x", a CR and # c is x', ['KEY="x"\r# c'], "x"],
  ["KEY='x', a CR and # c is x", ["KEY='x'\r# c"], "x"],
  ["KEY=x # c, a CR and OTHER=1 is x", ["KEY=x # c\rOTHER=1"], "x"],
  ["KEY=x # c is x", ["KEY=x # c"], "x"],
  ['KEY="x" # c is x', ['KEY="x" # c'], "x"],
  ["KEY='x' # c is x", ["KEY='x' # c"], "x"],
  ['KEY="x"# c is x', ['KEY="x"# c'], "x"],
  ["KEY=a #b # c is a", ["KEY=a #b # c"], "a"],
  ['KEY="a # b" keeps the # in the quotes', ['KEY="a # b"'], "a # b"],
  ['KEY=" x " and a space is x', ['KEY=" x " '], "x"],
  ["KEY=x# c keeps the # without a space", ["KEY=x# c"], "x# c"],
  ["KEY= # c is # c", ["KEY= # c"], "# c"],
  ['KEY="x without a closing quote is unchanged', ['KEY="x'], '"x'],
  ["quotes that do not match are unchanged", ["KEY='x\""], "'x\""],
  ["OTHERKEY and a comment of KEY do not match", ["OTHERKEY=1", "# KEY=1"], null],
  ["KEY= is null", ["KEY="], null],
  ["two lines of KEY give the value of the last line", ["KEY=1", 'export KEY="2"'], "2"],
];

describe("envValue", () => {
  it.each(CASES)("%s", (_, lines, want) => {
    expect(envValue(`${lines.join("\n")}\n`, "KEY")).toBe(want);
  });

  it("gives null for the empty text of a missing file", () => {
    expect(envValue("", "KEY")).toBeNull();
  });

  it("gives null for an empty last KEY= with no final newline", () => {
    expect(envValue("KEY=1\nKEY=", "KEY")).toBeNull();
  });

  it("reads a key with a regex character as text", () => {
    expect(envValue("AXB=1\nA.B=2\n", "A.B")).toBe("2");
    expect(envValue("AXB=1\n", "A.B")).toBeNull();
  });
});
