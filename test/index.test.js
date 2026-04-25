const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  cleanText,
  extractSessionIdFromFilePath,
  filterSessions,
  formatCwd,
  loadSessionsFromDatabase,
  normalizeSession,
  parseArgs,
  resolveConfig,
  truncate,
} = require("../src/index.js");

function createDatabase(sql) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-session-db-"));
  const dbPath = path.join(tempDir, "state.sqlite");
  const result = spawnSync("sqlite3", [dbPath, sql], {
    encoding: "utf8",
  });

  assert.equal(result.status, 0, result.stderr);
  return dbPath;
}

test("parseArgs parses keyword and list mode", () => {
  const result = parseArgs(["--list", "--limit", "20", "hello", "world"]);

  assert.deepEqual(result, {
    help: false,
    listOnly: true,
    limit: 20,
    query: "hello world",
  });
});

test("resolveConfig uses only local Codex database path", () => {
  const result = resolveConfig({
    CODEX_SESSION_DB_PATH: "/tmp/codex/state.sqlite",
  });

  assert.equal(result.dbPath, "/tmp/codex/state.sqlite");
  assert.equal(result.codexBin, "codex");
  assert.equal(Object.hasOwn(result, "sessionsDir"), false);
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

test("normalizeSession defaults unnamed title to dash", () => {
  const session = normalizeSession({
    id: "123",
    description: "First prompt",
  });

  assert.equal(session.title, "-");
  assert.equal(session.description, "First prompt");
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

test("extractSessionIdFromFilePath reads codex rollout ids", () => {
  const id = extractSessionIdFromFilePath(
    "/tmp/sessions/2026/04/08/rollout-2026-04-08T15-57-59-019d6c19-225e-7c72-98d4-cc5e1d09a0db.jsonl",
  );

  assert.equal(id, "019d6c19-225e-7c72-98d4-cc5e1d09a0db");
});

test("loadSessionsFromDatabase works with current schema", () => {
  const dbPath = createDatabase(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      updated_at INTEGER,
      source TEXT,
      cwd TEXT,
      title TEXT,
      archived INTEGER,
      first_user_message TEXT,
      model TEXT
    );
    INSERT INTO threads (id, updated_at, source, cwd, title, archived, first_user_message, model)
    VALUES ('session-1', 1710000000, 'cli', '/tmp/work', 'Current title', 0, 'First prompt', 'gpt-5.4');
  `);

  const sessions = loadSessionsFromDatabase(10, dbPath);

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "session-1");
  assert.equal(sessions[0].title, "-");
  assert.equal(sessions[0].description, "First prompt");
  assert.equal(sessions[0].model, "gpt-5.4");
});

test("loadSessionsFromDatabase sorts by time", () => {
  const dbPath = createDatabase(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      updated_at INTEGER,
      source TEXT,
      title TEXT
    );
    INSERT INTO threads (id, updated_at, source, title) VALUES ('old', 1, 'cli', 'Old');
    INSERT INTO threads (id, updated_at, source, title) VALUES ('new', 3, 'cli', 'New');
    INSERT INTO threads (id, updated_at, source, title) VALUES ('middle', 2, 'cli', 'Middle');
  `);

  const sessions = loadSessionsFromDatabase(10, dbPath);

  assert.deepEqual(
    sessions.map((session) => session.id),
    ["new", "middle", "old"],
  );
});

test("loadSessionsFromDatabase degrades on older schema", () => {
  const dbPath = createDatabase(`
    CREATE TABLE threads (
      rollout_path TEXT,
      created_at INTEGER,
      cwd TEXT,
      model_provider TEXT
    );
    INSERT INTO threads (rollout_path, created_at, cwd, model_provider)
    VALUES ('/tmp/sessions/2026/04/08/rollout-2026-04-08T15-57-59-019d6c19-225e-7c72-98d4-cc5e1d09a0db.jsonl', 1710000001, '/tmp/legacy', 'codex');
  `);

  const sessions = loadSessionsFromDatabase(10, dbPath);

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "019d6c19-225e-7c72-98d4-cc5e1d09a0db");
  assert.equal(sessions[0].title, "-");
  assert.equal(sessions[0].model, "codex");
  assert.equal(sessions[0].cwd, "/tmp/legacy");
});
