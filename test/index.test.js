const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const {
  applyScopeFilter,
  buildFooterText,
  buildScreenLines,
  cleanText,
  createRule,
  extractSessionIdFromFilePath,
  filterSessions,
  formatCwd,
  formatIndex,
  formatScopeLabel,
  formatSessionMeta,
  getSessionLocation,
  loadSessionsFromDatabase,
  loadProviderBaseUrls,
  isSessionInScope,
  isValidScope,
  normalizeSession,
  normalizePathForScope,
  parseProviderBaseUrls,
  parseArgs,
  parseTomlString,
  resolveConfig,
  stripAnsi,
  stripWrappedQuotes,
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
    scope: "cwd",
    cwd: process.cwd(),
  });
});

test("parseArgs parses scope", () => {
  const result = parseArgs(["--scope", "all", "hello"]);

  assert.equal(result.scope, "all");
  assert.equal(result.query, "hello");
});

test("resolveConfig uses only local Codex database path", () => {
  const result = resolveConfig({
    CODEX_SESSION_DB_PATH: "/tmp/codex/state.sqlite",
  });

  assert.equal(result.dbPath, "/tmp/codex/state.sqlite");
  assert.equal(result.configPath, "/tmp/codex/config.toml");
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

test("normalizeSession resolves api base url from provider", () => {
  const session = normalizeSession(
    {
      id: "123",
      model: "gpt-5.4",
      model_provider: "custom",
    },
    {
      custom: "https://code.example.com/v1",
    },
  );

  assert.equal(session.apiBaseUrl, "https://code.example.com/v1");
  assert.match(session.haystack, /code\.example\.com/);
});

test("filterSessions searches across title, description, model and cwd", () => {
  const sessions = [
    {
      cwd: "/workspace/a",
      haystack: "hello intro gpt-5.4 openai https://api.openai.com/v1 ~/a",
    },
    {
      cwd: "/workspace/b",
      haystack: "other text gpt-5.2 custom https://code.example.com/v1 ~/b",
    },
  ];

  assert.equal(filterSessions(sessions, "hello", "all", "/workspace/a").length, 1);
  assert.equal(filterSessions(sessions, "gpt-5.2", "all", "/workspace/a").length, 1);
  assert.equal(filterSessions(sessions, "code.example.com", "all", "/workspace/a").length, 1);
  assert.equal(filterSessions(sessions, "", "all", "/workspace/a").length, 2);
  assert.equal(filterSessions(sessions, "", "cwd", "/workspace/a").length, 1);
  assert.equal(filterSessions(sessions, "", "all", "/workspace/a").length, 2);
});

test("parseTomlString handles quoted strings", () => {
  assert.equal(parseTomlString('"https://code.example.com/v1"'), "https://code.example.com/v1");
  assert.equal(parseTomlString("'https://code.example.com/v1'"), "https://code.example.com/v1");
});

test("stripWrappedQuotes removes matching quotes", () => {
  assert.equal(stripWrappedQuotes('"custom"'), "custom");
  assert.equal(stripWrappedQuotes("'custom'"), "custom");
  assert.equal(stripWrappedQuotes("custom"), "custom");
});

test("parseProviderBaseUrls reads provider base urls", () => {
  const providerBaseUrls = parseProviderBaseUrls(`
model_provider = "custom"

[model_providers.custom]
base_url = "https://code.example.com/v1"

[model_providers.openai]
base_url = 'https://api.openai.com/v1'
  `);

  assert.deepEqual(providerBaseUrls, {
    custom: "https://code.example.com/v1",
    openai: "https://api.openai.com/v1",
  });
});

test("loadProviderBaseUrls reads from config file", () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-session-config-"));
  const configPath = path.join(tempDir, "config.toml");
  fs.writeFileSync(
    configPath,
    `
[model_providers.custom]
base_url = "https://code.example.com/v1"
    `.trim(),
    "utf8",
  );

  assert.deepEqual(loadProviderBaseUrls(configPath), {
    custom: "https://code.example.com/v1",
  });
});

test("format helpers build compact product labels", () => {
  assert.equal(formatIndex(3), "03");
  assert.equal(createRule(5), "------------");
  assert.equal(formatScopeLabel("all", "/workspace/demo"), "ALL");
  assert.equal(formatScopeLabel("cwd", "/workspace/demo"), "CWD /workspace/demo");
  assert.equal(
    formatSessionMeta({
      model: "gpt-5.4",
      modelProvider: "custom",
      updatedAt: "2026-04-25 14:00",
    }),
    "MODEL gpt-5.4  |  PROVIDER custom  |  TIME 2026-04-25 14:00",
  );
  assert.deepEqual(
    getSessionLocation({
      apiBaseUrl: "https://code.example.com/v1",
      cwdLabel: "~/workspace/demo",
    }),
    {
      label: "API",
      value: "https://code.example.com/v1",
    },
  );
});

test("scope helpers filter current workspace sessions", () => {
  assert.equal(isValidScope("cwd"), true);
  assert.equal(isValidScope("all"), true);
  assert.equal(isValidScope("other"), false);
  assert.equal(normalizePathForScope("/workspace/demo/"), "/workspace/demo");
  assert.equal(
    isSessionInScope(
      {
        cwd: "/workspace/demo/sub",
      },
      "/workspace/demo",
    ),
    true,
  );
  assert.equal(
    isSessionInScope(
      {
        cwd: "/workspace/other",
      },
      "/workspace/demo",
    ),
    false,
  );
  assert.equal(
    applyScopeFilter(
      [
        { cwd: "/workspace/demo" },
        { cwd: "/workspace/demo/sub" },
        { cwd: "/workspace/other" },
      ],
      "cwd",
      "/workspace/demo",
    ).length,
    2,
  );
});

test("buildFooterText reflects visible range", () => {
  assert.equal(buildFooterText(5, 20, 0, 3), "1-3 visible  |  5 matched  |  20 total  |  live session index");
  assert.equal(buildFooterText(0, 20, 0, 0), "0 visible  |  0 matched  |  20 total  |  waiting for search");
});

test("buildScreenLines renders product style terminal layout", () => {
  const lines = buildScreenLines(
    [
      {
        title: "Session A",
        model: "gpt-5.4",
        modelProvider: "custom",
        updatedAt: "2026-04-25 14:00",
        apiBaseUrl: "https://code.example.com/v1",
        cwdLabel: "~/workspace/demo",
        description: "Fix search UI",
      },
    ],
    "search",
    0,
    0,
    {
      width: 80,
      listHeight: 2,
    },
    1,
    "cwd",
    "/workspace/demo",
  );

  const plain = stripAnsi(lines.join("\n"));

  assert.match(plain, /CODEX SESSION CENTER/);
  assert.match(plain, /Desk/);
  assert.match(plain, /Search \[search\]/);
  assert.match(plain, /Scope CWD \/workspace\/demo/);
  assert.match(plain, /Results 1\/1/);
  assert.match(plain, /> 01 Session A/);
  assert.match(plain, /ACTIVE/);
  assert.match(plain, /MODEL gpt-5\.4/);
  assert.match(plain, /API https:\/\/code\.example\.com\/v1/);
  assert.match(plain, /DIR ~\/workspace\/demo/);
  assert.match(plain, /简介 Fix search UI/);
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
      model_provider TEXT,
      model TEXT
    );
    INSERT INTO threads (id, updated_at, source, cwd, title, archived, first_user_message, model_provider, model)
    VALUES ('session-1', 1710000000, 'cli', '/tmp/work', 'Current title', 0, 'First prompt', 'custom', 'gpt-5.4');
  `);

  const sessions = loadSessionsFromDatabase(10, dbPath, {
    custom: "https://code.example.com/v1",
  });

  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].id, "session-1");
  assert.equal(sessions[0].title, "-");
  assert.equal(sessions[0].description, "First prompt");
  assert.equal(sessions[0].model, "gpt-5.4");
  assert.equal(sessions[0].apiBaseUrl, "https://code.example.com/v1");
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
