const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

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

function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArgs(argv);
  const config = resolveConfig(env);

  if (options.help) {
    printHelp();
    return;
  }

  ensureDatabase(config.dbPath);

  const sessions = loadSessions(options.limit, config.dbPath);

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
  return {
    dbPath: env.CODEX_SESSION_DB_PATH || path.join(os.homedir(), ".codex", "state_5.sqlite"),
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

function ensureDatabase(dbPath) {
  if (!fs.existsSync(dbPath)) {
    exitWithError(`找不到 Codex session 数据库: ${dbPath}`);
  }
}

function loadSessions(limit, dbPath) {
  const query = `
    SELECT json_object(
      'id', id,
      'title', COALESCE(NULLIF(title, ''), NULLIF(first_user_message, ''), id),
      'model', COALESCE(NULLIF(model, ''), 'unknown'),
      'description', COALESCE(NULLIF(first_user_message, ''), NULLIF(title, ''), ''),
      'cwd', cwd,
      'updated_at', updated_at
    )
    FROM threads
    WHERE archived = 0
      AND source = 'cli'
    ORDER BY updated_at DESC, id DESC
    LIMIT ${Number(limit)};
  `;

  let stdout = "";

  try {
    stdout = execFileSync("sqlite3", ["-readonly", dbPath, query], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    if (error && error.code === "ENOENT") {
      exitWithError("缺少 `sqlite3` 命令，无法读取 Codex session。");
    }

    const stderr = cleanText(error.stderr || "");
    exitWithError(stderr || "读取 Codex session 失败。");
  }

  const rows = stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .map((session) => normalizeSession(session));

  if (rows.length === 0) {
    exitWithError("没有可用的 Codex session。");
  }

  return rows;
}

function normalizeSession(session) {
  const title = cleanText(session.title) || session.id;
  const description = cleanText(session.description) || "暂无简介";
  const cwd = cleanText(session.cwd);
  const cwdLabel = formatCwd(cwd);
  const updatedAt = formatDate(session.updated_at);
  const model = cleanText(session.model) || "unknown";

  return {
    id: session.id,
    title,
    description,
    model,
    cwd,
    cwdLabel,
    updatedAt,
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
  cleanText,
  clampScroll,
  filterSessions,
  formatCwd,
  formatDate,
  loadSessions,
  main,
  normalizeSession,
  parseArgs,
  resolveConfig,
  truncate,
};
