const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  magenta: "\x1b[35m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  inverse: "\x1b[7m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearScreen: "\x1b[2J\x1b[H",
};

const DEFAULT_LIMIT = 200;
const CARD_LINE_COUNT = 5;
const DEFAULT_SCOPE = "cwd";
const SESSION_FILE_PATTERN =
  /rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f-]+)\.jsonl$/i;

function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  const config = resolveConfig(env);

  if (options.help) {
    printHelp();
    return;
  }

  ensureDataSources(config.dbPath);

  const sessions = loadSessions(options.limit, config);

  if (options.listOnly || !process.stdout.isTTY || !process.stdin.isTTY) {
    printList(sessions, options.query, options.scope, options.cwd);
    return;
  }

  openPicker(sessions, options.query, config.codexBin, options.scope, options.cwd);
}

function parseArgs(argv) {
  const options = {
    help: false,
    listOnly: false,
    limit: DEFAULT_LIMIT,
    query: "",
    scope: DEFAULT_SCOPE,
    cwd: process.cwd(),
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

    if (arg === "--scope") {
      const next = argv[index + 1];

      if (!isValidScope(next)) {
        exitWithError("`--scope` 只支持 `cwd` 或 `all`。");
      }

      options.scope = next;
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
    configPath: env.CODEX_SESSION_CONFIG_PATH || path.join(path.dirname(dbPath), "config.toml"),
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
  --scope <mode>  范围：cwd 或 all，默认 ${DEFAULT_SCOPE}

Examples:
  session
  session 测试
  session --list skill
  session --scope all
`);
}

function ensureDataSources(dbPath) {
  if (runSqliteJson(dbPath, "SELECT 1").ok) {
    return;
  }

  exitWithError(`找不到可读取的 Codex 数据库: ${dbPath}`);
}

function loadSessions(limit, configOrDbPath) {
  const dbPath = typeof configOrDbPath === "object" ? configOrDbPath.dbPath : configOrDbPath;
  const providerBaseUrls =
    typeof configOrDbPath === "object" ? loadProviderBaseUrls(configOrDbPath.configPath) : {};
  const rows = loadSessionsFromDatabase(limit, dbPath, providerBaseUrls);

  if (rows.length > 0) {
    return rows;
  }

  exitWithError("没有可用的 Codex session。");
}

function loadSessionsFromDatabase(limit, dbPath, providerBaseUrls = {}) {
  if (!hasTable(dbPath, "threads")) {
    return [];
  }

  const columns = getTableColumns(dbPath, "threads");
  const query = buildSessionQuery(columns);

  if (!query) {
    return [];
  }

  const result = runSqliteJson(dbPath, query, [limit]);

  if (!result.ok) {
    return [];
  }

  return result.rows.map((row) => normalizeSession(row, providerBaseUrls));
}

function hasTable(dbPath, tableName) {
  const result = runSqliteJson(dbPath, "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", [
    tableName,
  ]);

  return result.ok && result.rows.length > 0;
}

function getTableColumns(dbPath, tableName) {
  const result = runSqliteJson(dbPath, `PRAGMA table_info(${quoteIdentifier(tableName)})`);

  if (!result.ok) {
    return new Set();
  }

  return new Set(result.rows.map((row) => row.name));
}

function buildSessionQuery(columns) {
  if (!columns.has("id") && !columns.has("rollout_path")) {
    return "";
  }

  const idExpr = coalesceText(columns, ["id", "rollout_path"], "''");
  const titleExpr = coalesceText(columns, ["agent_nickname"], "'-'");
  const descriptionExpr = coalesceText(columns, ["first_user_message"], "''");
  const modelExpr = coalesceText(columns, ["model", "model_provider"], "'unknown'");
  const modelProviderExpr = coalesceText(columns, ["model_provider"], "''");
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
  const orderSql = `${updatedAtExpr} DESC`;

  return `
    SELECT
      ${idExpr} AS id,
      ${titleExpr} AS title,
      ${descriptionExpr} AS description,
      ${modelExpr} AS model,
      ${modelProviderExpr} AS model_provider,
      ${cwdExpr} AS cwd,
      ${rolloutPathExpr} AS rollout_path,
      ${updatedAtExpr} AS updated_at
    FROM threads
    ${whereSql}
    ORDER BY ${orderSql}
    LIMIT ?
  `;
}

function runSqliteJson(dbPath, sql, parameters = []) {
  const args = ["-readonly", "-json", dbPath, withBoundParameters(sql, parameters)];
  const result = spawnSync("sqlite3", args, {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });

  if (result.error || result.status !== 0) {
    return {
      ok: false,
      rows: [],
    };
  }

  try {
    return {
      ok: true,
      rows: result.stdout.trim() ? JSON.parse(result.stdout) : [],
    };
  } catch {
    return {
      ok: false,
      rows: [],
    };
  }
}

function loadProviderBaseUrls(configPath) {
  if (!configPath) {
    return {};
  }

  try {
    const content = fs.readFileSync(configPath, "utf8");
    return parseProviderBaseUrls(content);
  } catch {
    return {};
  }
}

function parseProviderBaseUrls(content) {
  const providerBaseUrls = {};
  let currentProvider = "";

  for (const rawLine of String(content || "").split(/\r?\n/u)) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const sectionMatch = line.match(/^\[\s*model_providers\.(.+?)\s*\]\s*$/u);

    if (sectionMatch) {
      currentProvider = stripWrappedQuotes(sectionMatch[1].trim());
      continue;
    }

    if (!currentProvider) {
      continue;
    }

    const baseUrlMatch = line.match(/^base_url\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/u);

    if (baseUrlMatch) {
      providerBaseUrls[currentProvider] = parseTomlString(baseUrlMatch[1]);
    }
  }

  return providerBaseUrls;
}

function stripWrappedQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

function parseTomlString(value) {
  if (value.startsWith("'") && value.endsWith("'")) {
    return value.slice(1, -1);
  }

  if (value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }

  return value;
}

function withBoundParameters(sql, parameters) {
  return parameters.reduce((currentSql, parameter) => currentSql.replace("?", toSqlLiteral(parameter)), sql);
}

function toSqlLiteral(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }

  if (value === null || value === undefined) {
    return "NULL";
  }

  return `'${String(value).replace(/'/g, "''")}'`;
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

function normalizeSession(session, providerBaseUrls = {}) {
  const rolloutPath = cleanText(session.rollout_path);
  const rawId = cleanText(session.id);
  const id =
    extractSessionIdFromFilePath(rawId) ||
    rawId ||
    extractSessionIdFromFilePath(rolloutPath) ||
    "unknown-session";
  const title = cleanText(session.title) || "-";
  const description = cleanText(session.description);
  const cwd = cleanText(session.cwd);
  const cwdLabel = formatCwd(cwd);
  const updatedAtEpoch = Number(session.updated_at) || 0;
  const updatedAt = formatDate(updatedAtEpoch);
  const model = cleanText(session.model) || "unknown";
  const modelProvider = cleanText(session.model_provider);
  const apiBaseUrl = cleanText(providerBaseUrls[modelProvider] || session.api_base_url);

  return {
    id,
    title,
    description,
    model,
    modelProvider,
    apiBaseUrl,
    cwd,
    cwdLabel,
    updatedAt,
    updatedAtEpoch,
    haystack: `${title}\n${description}\n${model}\n${modelProvider}\n${apiBaseUrl}\n${cwd}`.toLowerCase(),
  };
}

function printList(sessions, initialQuery, scope = DEFAULT_SCOPE, cwd = process.cwd()) {
  const filtered = filterSessions(sessions, initialQuery, scope, cwd);

  if (filtered.length === 0) {
    exitWithError(`没有匹配关键字 "${initialQuery}" 的 session。`);
  }

  filtered.forEach((session, index) => {
    const location = getSessionLocation(session);
    const directory = ` | DIR ${truncate(session.cwdLabel || "-", 40)}`;
    const note = session.description ? ` | 简介 ${truncate(session.description, 48)}` : "";

    console.log(`[${formatIndex(index + 1)}] ${session.title}`);
    console.log(`     ${truncate(formatSessionMeta(session), 96)}`);
    console.log(`     ${truncate(`${location.label} ${location.value}`, 96)}${directory}${note}`);
    console.log("");
  });
}

function openPicker(sessions, initialQuery, codexBin, initialScope = DEFAULT_SCOPE, currentCwd = process.cwd()) {
  let query = initialQuery;
  let scope = initialScope;
  let selectedIndex = 0;
  let scrollOffset = 0;
  let filtered = filterSessions(sessions, query, scope, currentCwd);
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
    renderScreen(filtered, query, selectedIndex, scrollOffset, layout, sessions.length, scope, currentCwd);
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
    filtered = filterSessions(sessions, query, scope, currentCwd);
    selectedIndex = 0;
    scrollOffset = 0;
    rerender();
  };

  const updateScope = (nextScope) => {
    scope = nextScope;
    filtered = filterSessions(sessions, query, scope, currentCwd);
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

    if (chunk === "\t") {
      updateScope(scope === "cwd" ? "all" : "cwd");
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

function renderScreen(filtered, query, selectedIndex, scrollOffset, layout, totalCount = filtered.length, scope = DEFAULT_SCOPE, currentCwd = process.cwd()) {
  process.stdout.write(ANSI.clearScreen);
  process.stdout.write(
    buildScreenLines(filtered, query, selectedIndex, scrollOffset, layout, totalCount, scope, currentCwd).join("\n"),
  );
}

function getLayout() {
  const width = process.stdout.columns || 100;
  const height = process.stdout.rows || 24;
  const reservedLines = 6;
  const listHeight = Math.max(1, Math.floor((height - reservedLines) / CARD_LINE_COUNT));
  const pageStep = Math.max(1, listHeight - 1);

  return {
    width,
    height,
    cardLineCount: CARD_LINE_COUNT,
    listHeight,
    pageStep,
  };
}

function buildScreenLines(
  filtered,
  query,
  selectedIndex,
  scrollOffset,
  layout,
  totalCount = filtered.length,
  scope = DEFAULT_SCOPE,
  currentCwd = process.cwd(),
) {
  const lines = [];
  const queryLabel = query ? query : "ALL";
  const visible = filtered.slice(scrollOffset, scrollOffset + layout.listHeight);
  const selectedLabel = filtered.length > 0 ? formatIndex(selectedIndex + 1) : "--";
  const statusLine = [
    `Search [${queryLabel}]`,
    `Scope ${formatScopeLabel(scope, currentCwd)}`,
    `Results ${filtered.length}/${totalCount}`,
    `Focus ${selectedLabel}`,
  ].join("  |  ");

  lines.push(`${ANSI.bold}${ANSI.cyan}CODEX SESSION CENTER${ANSI.reset}${ANSI.gray}  |  ${ANSI.reset}${ANSI.magenta}Desk${ANSI.reset}`);
  lines.push(`${ANSI.dim}${truncate(statusLine, layout.width)}${ANSI.reset}`);
  lines.push(
    `${ANSI.dim}${truncate("Resume Enter  |  Navigate j/k or arrows  |  Scope Tab  |  Browse PgUp/PgDn  |  Exit Esc", layout.width)}${ANSI.reset}`,
  );
  lines.push(`${ANSI.gray}${createRule(layout.width)}${ANSI.reset}`);

  if (filtered.length === 0) {
    lines.push(`${ANSI.yellow}NO SESSION MATCHED${ANSI.reset}`);
    lines.push(`${ANSI.gray}Refine search terms or press Backspace to broaden results.${ANSI.reset}`);
    lines.push("");
    lines.push(`${ANSI.gray}${createRule(layout.width)}${ANSI.reset}`);
  } else {
    visible.forEach((session, index) => {
      lines.push(...renderSessionCard(session, scrollOffset + index, selectedIndex, layout));
    });
  }

  lines.push(
    `${ANSI.dim}${truncate(buildFooterText(filtered.length, totalCount, scrollOffset, visible.length), layout.width)}${ANSI.reset}`,
  );

  return lines;
}

function renderSessionCard(session, absoluteIndex, selectedIndex, layout) {
  const isSelected = absoluteIndex === selectedIndex;
  const location = getSessionLocation(session);
  const indexLabel = formatIndex(absoluteIndex + 1);
  const titlePrefix = isSelected
    ? `${ANSI.bold}${ANSI.cyan}> ${indexLabel}${ANSI.reset}`
    : `${ANSI.gray}  ${indexLabel}${ANSI.reset}`;
  const titleWidth = Math.max(18, layout.width - 7 - indexLabel.length);
  const detailWidth = Math.max(18, layout.width - 2);
  const rule = `${isSelected ? ANSI.cyan : ANSI.gray}${createRule(layout.width, isSelected ? "=" : "-")}${ANSI.reset}`;
  const badge = isSelected ? `${ANSI.green}ACTIVE${ANSI.reset}` : `${ANSI.gray}READY${ANSI.reset}`;
  const directoryLine = session.apiBaseUrl
    ? `DIR ${session.cwdLabel || "-"}${session.description ? `  |  简介 ${session.description}` : ""}`
    : session.description
      ? `简介 ${session.description}`
      : "";
  const tone = isSelected ? ANSI.white : ANSI.gray;

  return [
    `${titlePrefix} ${isSelected ? ANSI.bold : ""}${truncate(session.title, Math.max(12, titleWidth - 10))}${ANSI.reset}  ${badge}`,
    `${tone}  ${truncate(formatSessionMeta(session), detailWidth)}${ANSI.reset}`,
    `${tone}  ${truncate(`${location.label} ${location.value}`, detailWidth)}${ANSI.reset}`,
    directoryLine ? `${tone}  ${truncate(directoryLine, detailWidth)}${ANSI.reset}` : "",
    rule,
  ];
}

function buildFooterText(filteredCount, totalCount, scrollOffset, visibleCount) {
  if (filteredCount === 0) {
    return `0 visible  |  0 matched  |  ${totalCount} total  |  waiting for search`;
  }

  return `${scrollOffset + 1}-${scrollOffset + visibleCount} visible  |  ${filteredCount} matched  |  ${totalCount} total  |  live session index`;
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

function filterSessions(sessions, query, scope = DEFAULT_SCOPE, currentCwd = process.cwd()) {
  const normalized = cleanText(query).toLowerCase();
  const scopedSessions = applyScopeFilter(sessions, scope, currentCwd);

  if (!normalized) {
    return scopedSessions;
  }

  return scopedSessions.filter((session) => session.haystack.includes(normalized));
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

function createRule(width, character = "-") {
  return character.repeat(Math.max(12, width));
}

function isValidScope(scope) {
  return scope === "cwd" || scope === "all";
}

function applyScopeFilter(sessions, scope = DEFAULT_SCOPE, currentCwd = process.cwd()) {
  if (scope === "all") {
    return sessions;
  }

  return sessions.filter((session) => isSessionInScope(session, currentCwd));
}

function isSessionInScope(session, currentCwd = process.cwd()) {
  const normalizedCurrentCwd = normalizePathForScope(currentCwd);
  const normalizedSessionCwd = normalizePathForScope(session.cwd);

  if (!normalizedCurrentCwd || !normalizedSessionCwd) {
    return false;
  }

  return normalizedSessionCwd === normalizedCurrentCwd || normalizedSessionCwd.startsWith(`${normalizedCurrentCwd}/`);
}

function normalizePathForScope(value) {
  return String(value || "").replace(/\/+$/u, "");
}

function formatIndex(index) {
  return String(index).padStart(2, "0");
}

function formatSessionMeta(session) {
  const segments = [`MODEL ${session.model}`];

  if (session.modelProvider) {
    segments.push(`PROVIDER ${session.modelProvider}`);
  }

  segments.push(`TIME ${session.updatedAt}`);

  return segments.join("  |  ");
}

function getSessionLocation(session) {
  if (session.apiBaseUrl) {
    return {
      label: "API",
      value: session.apiBaseUrl,
    };
  }

  return {
    label: "DIR",
    value: session.cwdLabel || "-",
  };
}

function formatScopeLabel(scope, currentCwd = process.cwd()) {
  if (scope === "all") {
    return "ALL";
  }

  return `CWD ${formatCwd(currentCwd)}`;
}

function stripAnsi(value) {
  return String(value || "").replace(/\x1B\[[0-?]*[ -/]*[@-~]/gu, "");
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
  buildSessionQuery,
  buildFooterText,
  buildScreenLines,
  cleanText,
  clampScroll,
  coalesceNumber,
  coalesceText,
  createRule,
  applyScopeFilter,
  extractSessionIdFromFilePath,
  filterSessions,
  formatCwd,
  formatDate,
  formatIndex,
  formatSessionMeta,
  formatScopeLabel,
  getTableColumns,
  getSessionLocation,
  hasTable,
  isSessionInScope,
  isValidScope,
  loadSessions,
  loadSessionsFromDatabase,
  loadProviderBaseUrls,
  main,
  normalizePathForScope,
  normalizeSession,
  parseArgs,
  parseProviderBaseUrls,
  parseIsoDateToSeconds,
  parseTomlString,
  quoteIdentifier,
  resolveConfig,
  runSqliteJson,
  stripAnsi,
  stripWrappedQuotes,
  toSqlLiteral,
  truncate,
  withBoundParameters,
};
