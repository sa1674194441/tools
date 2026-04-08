const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const Database = require("better-sqlite3");

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
  inverse: "\x1b[7m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearScreen: "\x1b[2J\x1b[H",
};

const DEFAULT_LIMIT = 200;
const SESSION_FILE_PATTERN =
  /rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]+)\.jsonl$/i;

function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  const config = resolveConfig(env);

  if (options.help) {
    printHelp();
    return;
  }

  ensureDataSources(config.dbPath, config.sessionsDir);

  const sessions = loadSessions(options.limit, config);

  if (options.listOnly || !process.stdout.isTTY || !process.stdin.isTTY) {
    printList(sessions, options.query);
    return;
  }

  openPicker(sessions, options.query, config.codexBin);
}

function parseArgs(argv) {
  const options = {
    help: false,
    listOnly: false,
    limit: DEFAULT_LIMIT,
    query: "",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "-h" || arg === "--help") {
      options.help = true;
      continue;
    }

    if (arg === "-l" || arg === "--list") {
      options.listOnly = true;
      continue;
    }

    if (arg === "--limit") {
      const next = argv[index + 1];
      const value = Number(next);

      if (!next || !Number.isInteger(value) || value <= 0) {
        exitWithError("`--limit` 需要一个正整数。");
      }

      options.limit = value;
      index += 1;
      continue;
    }

    if (arg.startsWith("-")) {
      exitWithError(`不支持的参数: ${arg}`);
    }

    options.query = options.query ? `${options.query} ${arg}` : arg;
  }

  return options;
}

function resolveConfig(env = process.env) {
  const dbPath = env.CODEX_SESSION_DB_PATH || path.join(os.homedir(), ".codex", "state_5.sqlite");

  return {
    dbPath,
    sessionsDir: env.CODEX_SESSION_SESSIONS_DIR || path.join(path.dirname(dbPath), "sessions"),
    codexBin: env.CODEX_SESSION_CODEX_BIN || "codex",
  };
}

function printHelp() {
  console.log(`session [keyword]

展示 Codex session 列表，支持关键字筛选、方向键选择、回车进入。

Options:
  -h, --help      显示帮助
  -l, --list      只输出列表，不进入交互模式
  --limit <n>     最多读取多少条 session，默认 ${DEFAULT_LIMIT}

Examples:
  session
  session 测试
  session --list skill
`);
}

function ensureDataSources(dbPath, sessionsDir) {
  if (fs.existsSync(dbPath) || fs.existsSync(sessionsDir)) {
    return;
  }

  exitWithError(`找不到 Codex session 数据源: ${dbPath} 或 ${sessionsDir}`);
}

function loadSessions(limit, configOrDbPath, maybeSessionsDir) {
  const config = normalizeLoadConfig(configOrDbPath, maybeSessionsDir);

  if (fs.existsSync(config.dbPath)) {
    const rows = loadSessionsFromDatabase(limit, config.dbPath);

    if (rows.length > 0) {
      return rows;
    }
  }

  if (fs.existsSync(config.sessionsDir)) {
    const rows = loadSessionsFromJsonl(limit, config.sessionsDir);

    if (rows.length > 0) {
      return rows;
    }
  }

  exitWithError("没有可用的 Codex session。");
}

function normalizeLoadConfig(configOrDbPath, maybeSessionsDir) {
  if (configOrDbPath && typeof configOrDbPath === "object") {
    return {
      dbPath: configOrDbPath.dbPath,
      sessionsDir: configOrDbPath.sessionsDir,
    };
  }

  const dbPath = configOrDbPath;

  return {
    dbPath,
    sessionsDir: maybeSessionsDir || path.join(path.dirname(dbPath), "sessions"),
  };
}

function loadSessionsFromDatabase(limit, dbPath) {
  let db;

  try {
    db = new Database(dbPath, {
      readonly: true,
      fileMustExist: true,
    });

    if (!hasTable(db, "threads")) {
      return [];
    }

    const columns = getTableColumns(db, "threads");
    const query = buildSessionQuery(columns);

    if (!query) {
      return [];
    }

    return db
      .prepare(query)
      .all(limit)
      .map((row) => normalizeSession(row));
  } catch {
    return [];
  } finally {
    if (db) {
      db.close();
    }
  }
}

function hasTable(db, tableName) {
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);

  return Boolean(row);
}

function getTableColumns(db, tableName) {
  return new Set(db.prepare(`PRAGMA table_info(${quoteIdentifier(tableName)})`).all().map((row) => row.name));
}

function buildSessionQuery(columns) {
  if (!columns.has("id") && !columns.has("rollout_path")) {
    return "";
  }

  const idExpr = coalesceText(columns, ["id", "rollout_path"], "''");
  const titleExpr = coalesceText(columns, ["title", "first_user_message", "agent_nickname"], idExpr);
  const descriptionExpr = coalesceText(columns, ["first_user_message", "title", "agent_role"], "''");
  const modelExpr = coalesceText(columns, ["model", "model_provider"], "'unknown'");
  const cwdExpr = coalesceText(columns, ["cwd"], "''");
  const rolloutPathExpr = coalesceText(columns, ["rollout_path"], "''");
  const updatedAtExpr = coalesceNumber(columns, ["updated_at", "created_at"], "0");
  const whereClauses = [];

  if (columns.has("archived")) {
    whereClauses.push(`COALESCE(${quoteIdentifier("archived")}, 0) = 0`);
  }

  if (columns.has("source")) {
    whereClauses.push(
      `(${quoteIdentifier("source")} = 'cli' OR ${quoteIdentifier("source")} = '' OR ${quoteIdentifier(
        "source",
      )} IS NULL)`,
    );
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
  const orderSql = columns.has("updated_at")
    ? `${quoteIdentifier("updated_at")} DESC`
    : columns.has("created_at")
      ? `${quoteIdentifier("created_at")} DESC`
      : `${columns.has("id") ? quoteIdentifier("id") : quoteIdentifier("rollout_path")} DESC`;

  return `
    SELECT
      ${idExpr} AS id,
      ${titleExpr} AS title,
      ${descriptionExpr} AS description,
      ${modelExpr} AS model,
      ${cwdExpr} AS cwd,
      ${rolloutPathExpr} AS rollout_path,
      ${updatedAtExpr} AS updated_at
    FROM threads
    ${whereSql}
    ORDER BY ${orderSql}
    LIMIT ?
  `;
}

function coalesceText(columns, candidates, fallbackSql) {
  const expressions = candidates
    .filter((candidate) => columns.has(candidate))
    .map((candidate) => `NULLIF(${quoteIdentifier(candidate)}, '')`);

  if (expressions.length === 0) {
    return fallbackSql;
  }

  return `COALESCE(${expressions.join(", ")}, ${fallbackSql})`;
}

function coalesceNumber(columns, candidates, fallbackSql) {
  const expressions = candidates.filter((candidate) => columns.has(candidate)).map((candidate) => quoteIdentifier(candidate));

  if (expressions.length === 0) {
    return fallbackSql;
  }

  return `COALESCE(${expressions.join(", ")}, ${fallbackSql})`;
}

function quoteIdentifier(value) {
  return `"${String(value).replace(/"/g, "\"\"")}"`;
}

function loadSessionsFromJsonl(limit, sessionsDir) {
  const files = collectSessionFiles(sessionsDir)
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, Math.max(limit * 3, limit));

  const rows = [];

  for (const file of files) {
    const session = parseSessionFile(file.path, file.mtimeMs);

    if (!session) {
      continue;
    }

    rows.push(normalizeSession(session));

    if (rows.length >= limit) {
      break;
    }
  }

  return rows;
}

function collectSessionFiles(rootDir) {
  const stack = [rootDir];
  const files = [];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    const entries = safeReadDir(currentDir);

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) {
        continue;
      }

      const stat = fs.statSync(fullPath);
      files.push({
        path: fullPath,
        mtimeMs: stat.mtimeMs,
      });
    }
  }

  return files;
}

function safeReadDir(dirPath) {
  try {
    return fs.readdirSync(dirPath, {
      withFileTypes: true,
    });
  } catch {
    return [];
  }
}

function parseSessionFile(filePath, fallbackMtimeMs = Date.now()) {
  let content = "";

  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const session = {
    id: extractSessionIdFromFilePath(filePath),
    title: "",
    description: "",
    model: "unknown",
    cwd: "",
    rollout_path: filePath,
    updated_at: Math.floor(fallbackMtimeMs / 1000),
  };

  for (const line of content.split("\n")) {
    const trimmed = line.trim();

    if (!trimmed) {
      continue;
    }

    let record;

    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }

    applyJsonlRecord(session, record);

    if (session.id && session.title && session.description && session.model !== "unknown" && session.cwd) {
      break;
    }
  }

  if (!session.id) {
    return null;
  }

  return session;
}

function applyJsonlRecord(session, record) {
  if (record.type === "session_meta" && record.payload) {
    if (!session.id && record.payload.id) {
      session.id = cleanText(record.payload.id);
    }

    if (!session.cwd && record.payload.cwd) {
      session.cwd = cleanText(record.payload.cwd);
    }

    if (record.payload.timestamp) {
      session.updated_at = parseIsoDateToSeconds(record.payload.timestamp, session.updated_at);
    }
  }

  if (record.type === "turn_context" && record.payload) {
    if (record.payload.model) {
      session.model = cleanText(record.payload.model);
    }

    if (!session.cwd && record.payload.cwd) {
      session.cwd = cleanText(record.payload.cwd);
    }
  }

  if (record.type === "response_item" && record.payload && record.payload.type === "message" && record.payload.role === "user") {
    const text = extractMessageText(record.payload.content);

    if (!text) {
      return;
    }

    if (!session.description) {
      session.description = text;
    }

    if (!session.title) {
      session.title = text;
    }
  }
}

function extractMessageText(content) {
  if (!Array.isArray(content)) {
    return "";
  }

  return cleanText(
    content
      .map((part) => {
        if (!part || typeof part !== "object") {
          return "";
        }

        if (typeof part.text === "string") {
          return part.text;
        }

        if (typeof part.input_text === "string") {
          return part.input_text;
        }

        return "";
      })
      .join(" "),
  );
}

function extractSessionIdFromFilePath(filePath) {
  const match = String(filePath).match(SESSION_FILE_PATTERN);

  return match ? match[1] : "";
}

function parseIsoDateToSeconds(value, fallbackValue) {
  const timestamp = Date.parse(value);

  if (Number.isNaN(timestamp)) {
    return fallbackValue;
  }

  return Math.floor(timestamp / 1000);
}

function normalizeSession(session) {
  const rolloutPath = cleanText(session.rollout_path);
  const rawId = cleanText(session.id);
  const id =
    extractSessionIdFromFilePath(rawId) ||
    rawId ||
    extractSessionIdFromFilePath(rolloutPath) ||
    "unknown-session";
  const title = cleanText(session.title) || cleanText(session.description) || id;
  const description = cleanText(session.description) || title || "暂无简介";
  const cwd = cleanText(session.cwd);
  const cwdLabel = formatCwd(cwd);
  const updatedAtEpoch = Number(session.updated_at) || 0;
  const updatedAt = formatDate(updatedAtEpoch);
  const model = cleanText(session.model) || "unknown";

  return {
    id,
    title,
    description,
    model,
    cwd,
    cwdLabel,
    updatedAt,
    updatedAtEpoch,
    haystack: `${title}\n${description}\n${model}\n${cwd}`.toLowerCase(),
  };
}

function printList(sessions, initialQuery) {
  const filtered = filterSessions(sessions, initialQuery);

  if (filtered.length === 0) {
    exitWithError(`没有匹配关键字 "${initialQuery}" 的 session。`);
  }

  filtered.forEach((session, index) => {
    console.log(`${index + 1}. ${session.title}`);
    console.log(`   model: ${session.model} | updated: ${session.updatedAt} | cwd: ${session.cwdLabel}`);
    console.log(`   intro: ${session.description}`);
  });
}

function openPicker(sessions, initialQuery, codexBin) {
  let query = initialQuery;
  let selectedIndex = 0;
  let scrollOffset = 0;
  let filtered = filterSessions(sessions, query);
  let shuttingDown = false;

  const cleanup = () => {
    if (shuttingDown) {
      return;
    }

    shuttingDown = true;
    process.stdout.write(ANSI.showCursor);

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }

    process.stdin.pause();
    process.stdout.write(ANSI.reset);
  };

  const rerender = () => {
    if (selectedIndex >= filtered.length) {
      selectedIndex = Math.max(0, filtered.length - 1);
    }

    if (selectedIndex < 0) {
      selectedIndex = 0;
    }

    const layout = getLayout();
    scrollOffset = clampScroll(selectedIndex, scrollOffset, filtered.length, layout.listHeight);
    renderScreen(filtered, query, selectedIndex, scrollOffset, layout, sessions.length);
  };

  const exitPicker = (code) => {
    cleanup();
    process.stdout.write("\n");
    process.exit(code);
  };

  const launchSession = () => {
    const target = filtered[selectedIndex];

    if (!target) {
      return;
    }

    cleanup();
    process.stdout.write("\n");

    const child = spawnSync(codexBin, ["resume", target.id], {
      stdio: "inherit",
    });

    if (child.error) {
      if (child.error.code === "ENOENT") {
        exitWithError("找不到 `codex` 命令，无法进入 session。");
      }

      exitWithError(`启动 Codex 失败: ${child.error.message}`);
    }

    process.exit(child.status ?? 0);
  };

  const updateFilter = (nextQuery) => {
    query = nextQuery;
    filtered = filterSessions(sessions, query);
    selectedIndex = 0;
    scrollOffset = 0;
    rerender();
  };

  process.on("exit", cleanup);
  process.on("SIGINT", () => exitPicker(130));
  process.stdout.on("resize", rerender);

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  process.stdout.write(ANSI.hideCursor);

  rerender();

  process.stdin.on("data", (chunk) => {
    if (chunk === "\u0003") {
      exitPicker(130);
      return;
    }

    if (chunk === "\u001b") {
      exitPicker(0);
      return;
    }

    if (chunk === "\r" || chunk === "\n") {
      if (filtered.length > 0) {
        launchSession();
      }
      return;
    }

    if (chunk === "\u007f") {
      if (query.length > 0) {
        updateFilter(query.slice(0, -1));
      }
      return;
    }

    if (chunk === "\u001b[A" || chunk === "k") {
      if (filtered.length > 0) {
        selectedIndex = Math.max(0, selectedIndex - 1);
        rerender();
      }
      return;
    }

    if (chunk === "\u001b[B" || chunk === "j") {
      if (filtered.length > 0) {
        selectedIndex = Math.min(filtered.length - 1, selectedIndex + 1);
        rerender();
      }
      return;
    }

    if (chunk === "\u001b[5~") {
      const layout = getLayout();

      if (filtered.length > 0) {
        selectedIndex = Math.max(0, selectedIndex - layout.pageStep);
        rerender();
      }
      return;
    }

    if (chunk === "\u001b[6~") {
      const layout = getLayout();

      if (filtered.length > 0) {
        selectedIndex = Math.min(filtered.length - 1, selectedIndex + layout.pageStep);
        rerender();
      }
      return;
    }

    if (chunk === "\u001b[H") {
      selectedIndex = 0;
      rerender();
      return;
    }

    if (chunk === "\u001b[F") {
      selectedIndex = Math.max(0, filtered.length - 1);
      rerender();
      return;
    }

    if (!chunk.startsWith("\u001b")) {
      const printable = [...chunk]
        .filter((character) => !/[\u0000-\u001f\u007f]/.test(character))
        .join("");

      if (printable) {
        updateFilter(query + printable);
      }
    }
  });
}

function renderScreen(filtered, query, selectedIndex, scrollOffset, layout, totalCount = filtered.length) {
  const lines = [];
  const queryLabel = query ? query : "全部";
  const visible = filtered.slice(scrollOffset, scrollOffset + layout.listHeight);

  lines.push(`${ANSI.bold}${ANSI.cyan}Codex Sessions${ANSI.reset}`);
  lines.push(`${ANSI.dim}筛选: ${queryLabel}${ANSI.reset}`);
  lines.push(`${ANSI.dim}输入关键字筛选，↑↓/j k 选择，Enter 进入，Esc 退出${ANSI.reset}`);
  lines.push("");

  if (filtered.length === 0) {
    lines.push("没有匹配的 session。继续输入关键字，或按 Backspace 删除。");
  } else {
    visible.forEach((session, index) => {
      const absoluteIndex = scrollOffset + index;
      const prefix = absoluteIndex === selectedIndex ? `${ANSI.inverse}> ` : "  ";
      const suffix = absoluteIndex === selectedIndex ? ANSI.reset : "";
      const titleWidth = Math.max(20, layout.width - 6);
      const metaWidth = Math.max(20, layout.width - 4);

      lines.push(`${prefix}${truncate(session.title, titleWidth)}${suffix}`);
      lines.push(
        `${ANSI.gray}  模型: ${session.model} | 时间: ${session.updatedAt} | 目录: ${truncate(
          session.cwdLabel,
          Math.max(12, metaWidth - 28),
        )}${ANSI.reset}`,
      );
      lines.push(`${ANSI.gray}  简介: ${truncate(session.description, metaWidth - 5)}${ANSI.reset}`);
      lines.push("");
    });
  }

  lines.push(`${ANSI.dim}已匹配 ${filtered.length} 条，总计 ${totalCount} 条。${ANSI.reset}`);

  process.stdout.write(ANSI.clearScreen);
  process.stdout.write(lines.join("\n"));
}

function getLayout() {
  const width = process.stdout.columns || 100;
  const height = process.stdout.rows || 24;
  const reservedLines = 6;
  const listHeight = Math.max(1, Math.floor((height - reservedLines) / 4));
  const pageStep = Math.max(1, listHeight - 1);

  return {
    width,
    listHeight,
    pageStep,
  };
}

function clampScroll(selectedIndex, currentOffset, total, visibleCount) {
  if (selectedIndex < currentOffset) {
    return selectedIndex;
  }

  const bottom = currentOffset + visibleCount - 1;

  if (selectedIndex > bottom) {
    return selectedIndex - visibleCount + 1;
  }

  return Math.max(0, Math.min(currentOffset, Math.max(0, total - visibleCount)));
}

function filterSessions(sessions, query) {
  const normalized = cleanText(query).toLowerCase();

  if (!normalized) {
    return sessions;
  }

  return sessions.filter((session) => session.haystack.includes(normalized));
}

function cleanText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(value, maxLength) {
  if (value.length <= maxLength) {
    return value;
  }

  if (maxLength <= 1) {
    return value.slice(0, maxLength);
  }

  return `${value.slice(0, maxLength - 1)}...`;
}

function formatCwd(cwd) {
  const home = os.homedir();

  if (!cwd) {
    return "-";
  }

  if (cwd === home) {
    return "~";
  }

  if (cwd.startsWith(`${home}/`)) {
    return `~/${cwd.slice(home.length + 1)}`;
  }

  return cwd;
}

function formatDate(epochSeconds) {
  const date = new Date(Number(epochSeconds) * 1000);

  if (Number.isNaN(date.getTime())) {
    return "-";
  }

  const year = date.getFullYear();
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  const hours = `${date.getHours()}`.padStart(2, "0");
  const minutes = `${date.getMinutes()}`.padStart(2, "0");

  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

function exitWithError(message) {
  console.error(message);
  process.exit(1);
}

module.exports = {
  DEFAULT_LIMIT,
  applyJsonlRecord,
  buildSessionQuery,
  cleanText,
  clampScroll,
  coalesceNumber,
  coalesceText,
  collectSessionFiles,
  extractMessageText,
  extractSessionIdFromFilePath,
  filterSessions,
  formatCwd,
  formatDate,
  getTableColumns,
  hasTable,
  loadSessions,
  loadSessionsFromDatabase,
  loadSessionsFromJsonl,
  main,
  normalizeSession,
  parseArgs,
  parseIsoDateToSeconds,
  parseSessionFile,
  quoteIdentifier,
  resolveConfig,
  safeReadDir,
  truncate,
};
