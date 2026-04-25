# codex-session

轻量级 Codex session 选择器：读取 macOS 本机 Codex SQLite 数据库，按时间倒序展示历史 session，选中后执行 `codex resume <session_id>`。

## 特性

- 只读取 `~/.codex/state_5.sqlite`，不单独安装数据库
- 使用 macOS 自带 `sqlite3` 命令，无 Node 原生数据库依赖
- 按 `updated_at` / `created_at` 时间倒序展示
- 支持关键字筛选标题、简介、模型、接口地址和目录
- 未命名 session 默认显示 `-`
- 展示内容保持精简，避免刷屏

## 安装

```bash
npm install -g @ai-tools/codex-session --registry http://npm.corp.hetao101.com/
```

本地开发：

```bash
npm install --registry http://npm.corp.hetao101.com/
npm test
```

## 使用

```bash
session
session 测试
session --list
session --list skill
session --limit 50
session --scope all
```

交互模式：

- 输入文字筛选
- `Tab` 切换范围：当前工作区 / 全部工作区
- `↑` / `↓` 或 `j` / `k` 选择
- `Enter` 恢复 session
- `Esc` 退出

## 输出

每条 session 展示：

- 名称：来自 Codex 自命名字段 `agent_nickname`，缺失时显示 `-`
- 时间：优先 `updated_at`，其次 `created_at`
- 模型：来自 `model` / `model_provider`
- 接口地址：来自 `~/.codex/config.toml` 中 `model_providers.<provider>.base_url`
- 目录：session 工作目录
- 简介：首条用户消息，内容会自动截断

## 配置

```bash
CODEX_SESSION_DB_PATH=/custom/state.sqlite session
CODEX_SESSION_CONFIG_PATH=/custom/config.toml session
CODEX_SESSION_CODEX_BIN=/custom/bin/codex session
```

范围筛选：

```bash
session --scope cwd
session --scope all
```

## 要求

- macOS
- Node.js `>=18`
- 已安装 `codex`
- 本机已有 Codex 数据库：`~/.codex/state_5.sqlite`
- 本机已有 Codex 配置：`~/.codex/config.toml`
