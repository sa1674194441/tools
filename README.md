# codex-session-picker

`codex-session-picker` 是一个面向终端的 Node CLI，用来浏览本机 Codex session 列表，并在选中后直接恢复对应 session。

## Features

- 从 `~/.codex/state_5.sqlite` 读取 session 元数据
- 展示 session 名称、模型、简介、最近更新时间和工作目录
- 支持关键字过滤
- 支持方向键或 `j` / `k` 选择
- 按回车后执行 `codex resume <session_id>`

## Requirements

- Node.js `>=18`
- 本机已安装 `codex`
- 本机可用 `sqlite3`
- 本机已有 `~/.codex/state_5.sqlite`

## Install

全局安装：

```bash
npm install -g codex-session-picker
```

本地开发：

```bash
npm install
npm test
npm run pack:dry-run
```

## Usage

```bash
session
session 测试
session --list skill --limit 50
```

交互模式下：

- 输入文字：筛选 session
- `↑` / `↓` 或 `j` / `k`：移动选中项
- `Enter`：进入选中的 session
- `Esc`：退出

## Environment Variables

- `CODEX_SESSION_DB_PATH`: 覆盖默认数据库路径
- `CODEX_SESSION_CODEX_BIN`: 覆盖默认 `codex` 可执行文件名

## Publish

发布前建议先执行：

```bash
npm test
npm pack --dry-run
```

确认包内容无误后再执行：

```bash
npm publish
```

如果你要发布到自己的 scope，可以修改 `package.json` 里的 `name`。
