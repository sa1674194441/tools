const test = require("node:test");
const assert = require("node:assert/strict");

const {
  cleanText,
  filterSessions,
  formatCwd,
  normalizeSession,
  parseArgs,
  truncate,
} = require("../src/index.js");

test("parseArgs parses keyword and list mode", () => {
  const result = parseArgs(["--list", "--limit", "20", "hello", "world"]);

  assert.deepEqual(result, {
    help: false,
    listOnly: true,
    limit: 20,
    query: "hello world",
  });
});

test("cleanText collapses whitespace", () => {
  assert.equal(cleanText("  hello \n   world  "), "hello world");
});

test("truncate shortens long text", () => {
  assert.equal(truncate("abcdef", 4), "abc...");
  assert.equal(truncate("abc", 4), "abc");
});

test("formatCwd compresses home directory", () => {
  assert.equal(formatCwd(process.env.HOME), "~");
});

test("normalizeSession builds searchable fields", () => {
  const session = normalizeSession({
    id: "123",
    title: "Title",
    description: "Intro",
    model: "gpt-5.4",
    cwd: `${process.env.HOME}/workspace/demo`,
    updated_at: 1710000000,
  });

  assert.equal(session.cwdLabel, "~/workspace/demo");
  assert.match(session.haystack, /title/);
  assert.match(session.haystack, /gpt-5\.4/);
});

test("filterSessions searches across title, description, model and cwd", () => {
  const sessions = [
    {
      haystack: "hello intro gpt-5.4 ~/a",
    },
    {
      haystack: "other text gpt-5.2 ~/b",
    },
  ];

  assert.equal(filterSessions(sessions, "hello").length, 1);
  assert.equal(filterSessions(sessions, "gpt-5.2").length, 1);
  assert.equal(filterSessions(sessions, "").length, 2);
});
