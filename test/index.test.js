const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Database = require("better-sqlite3");

const {
  cleanText,
  extractSessionIdFromFilePath,
  filterSessions,
  formatCwd,
  loadSessionsFromDatabase,
  loadSessionsFromJsonl,
  normalizeSession,
  parseArgs,
  resolveConfig,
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

test("resolveConfig derives sessions directory from db path", () => {
  const result = resolveConfig({
    CODEX_SESSION_DB_PATH: "/tmp/codex/state.sqlite",
  });

  assert.equal(result.dbPath, "/tmp/codex/state.sqlite");
  assert.equal(result.sessionsDir, "/tmp/codex/sessions");
  assert.equal(result.codexBin, "codex");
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

test("extractSessionIdFromFilePath reads codex rollout ids", () => {
  const id = extractSessionIdFromFilePath(
    "/tmp/sessions/2026/04/08/rollout-2026-04-08T15-57-59-019d6c19-225e-7c72-98d4-cc5e1d09a0db.jsonl",
  );

  assert.equal(id, "019d6c19-225e-7c72-98d4-cc5e1d09a0db");
});

test("loadSessionsFromDatabase works with current schema", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-session-db-"));
  const dbPath = path.join(tempDir, "state.sqlite");
  const db = new Database(dbPath);

  db.exec(`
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
  `);

  db.prepare(`
    INSERT INTO threads (id, updated_at, source, cwd, title, archived, first_user_message, model)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run("session-1", 1710000000, "cli", "/tmp/work", "Current title", 0, "First prompt", "gpt-5.4");

  db.close();

  const sessions = loadSessionsFromDatabase(10, dbPath);

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "session-1");
  assert.equal(sessions[0].title, "Current title");
  assert.equal(sessions[0].description, "First prompt");
  assert.equal(sessions[0].model, "gpt-5.4");
});

test("loadSessionsFromDatabase degrades on older schema", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-session-db-"));
  const dbPath = path.join(tempDir, "state.sqlite");
  const db = new Database(dbPath);

  db.exec(`
    CREATE TABLE threads (
      rollout_path TEXT,
      created_at INTEGER,
      cwd TEXT,
      model_provider TEXT
    );
  `);

  db.prepare(`
    INSERT INTO threads (rollout_path, created_at, cwd, model_provider)
    VALUES (?, ?, ?, ?)
  `).run(
    "/tmp/sessions/2026/04/08/rollout-2026-04-08T15-57-59-019d6c19-225e-7c72-98d4-cc5e1d09a0db.jsonl",
    1710000001,
    "/tmp/legacy",
    "codex",
  );

  db.close();

  const sessions = loadSessionsFromDatabase(10, dbPath);

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "019d6c19-225e-7c72-98d4-cc5e1d09a0db");
  assert.equal(sessions[0].model, "codex");
  assert.equal(sessions[0].cwd, "/tmp/legacy");
});

test("loadSessionsFromJsonl falls back to session files", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-session-jsonl-"));
  const sessionDir = path.join(tempDir, "2026", "04", "08");
  const filePath = path.join(
    sessionDir,
    "rollout-2026-04-08T15-57-59-019d6c19-225e-7c72-98d4-cc5e1d09a0db.jsonl",
  );

  fs.mkdirSync(sessionDir, {
    recursive: true,
  });

  const lines = [
    {
      type: "session_meta",
      payload: {
        id: "019d6c19-225e-7c72-98d4-cc5e1d09a0db",
        cwd: "/tmp/jsonl",
        timestamp: "2026-04-08T07:57:59.775Z",
      },
    },
    {
      type: "turn_context",
      payload: {
        model: "gpt-5.4",
      },
    },
    {
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: "hello from fallback",
          },
        ],
      },
    },
  ]
    .map((line) => JSON.stringify(line))
    .join("\n");

  fs.writeFileSync(filePath, lines, "utf8");

  const sessions = loadSessionsFromJsonl(10, tempDir);

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "019d6c19-225e-7c72-98d4-cc5e1d09a0db");
  assert.equal(sessions[0].title, "hello from fallback");
  assert.equal(sessions[0].model, "gpt-5.4");
});
