# @ai-tools/codex-session

`@ai-tools/codex-session` 是一个面向终端的 Node CLI，用来浏览本机 Codex session 列表，并在选中后直接恢复对应 session。

## 功能背景

Codex 日常使用里，session 数量一多，就会出现几个典型问题：

- 默认 `codex resume` picker 更偏向“最近会话选择”，不一定直接展示你真正关心的字段
- 当会话很多时，很难快速判断某个 session 是什么任务、用了什么模型、是否值得继续进入
- 不同机器上的 Codex 本地数据结构可能会有版本差异，直接依赖单一数据源容易失效

这个工具的目标就是把“恢复某个历史 session”这件事做成一个专门的 CLI：

- 展示 session 名称
- 展示使用模型
- 展示 session 简介
- 支持关键字筛选
- 选中后直接进入对应 session

它适合这些场景：

- 想从很多历史 session 里快速找到某个任务
- 想按模型区分不同会话
- 想通过首条用户消息快速识别 session 内容
- 想把这个能力独立成一个可发布、可复用的 Node CLI

## 核心能力

- 优先从 `~/.codex/state_5.sqlite` 读取 session 元数据
- 内置 sqlite 运行时，不依赖系统 `sqlite3` 命令
- 遇到 Codex 数据库 schema 差异时，可降级读取 `~/.codex/sessions/**/*.jsonl`
- 展示 session 名称、模型、简介、最近更新时间和工作目录
- 支持关键字过滤
- 支持方向键或 `j` / `k` 选择
- 按回车后执行 `codex resume <session_id>`

## 运行前提

- Node.js `>=18`
- 本机已安装 `codex`
- 本机已有 Codex 本地数据目录，通常是 `~/.codex`

## 安装

私有源地址：

```bash
https://npm.corp.hetao101.com/
```

全局安装：

```bash
npm install -g @ai-tools/codex-session --registry https://npm.corp.hetao101.com/
```

本地开发：

```bash
npm install --registry https://npm.corp.hetao101.com/
npm test
npm run pack:dry-run
```

## 效果预览

![codex-session terminal preview](./image.png)

## 使用文档

### 基本用法

```bash
session
```

作用：

- 读取本机可用的 Codex session
- 打开交互式列表
- 支持筛选和选择
- 回车后恢复选中的 session

### 带关键字筛选

```bash
session 测试
session skill
session gpt-5.4
```

关键字会匹配这些字段：

- session 标题
- session 简介
- 模型名
- 工作目录

### 只输出列表，不进入交互

```bash
session --list
session --list skill
session --list --limit 50
```

适合：

- 在脚本里快速查看结果
- 先确认某批 session 是否存在
- 调试当前筛选条件

### 限制读取数量

```bash
session --limit 50
session --list --limit 200
```

`--limit` 的含义是最多读取多少条 session 源数据。默认值是 `200`。

如果历史 session 很多，而目标会话比较久远，可以适当把 `--limit` 调大。

## 交互说明

交互模式下支持这些按键：

- 输入文字：筛选 session
- `Backspace`：删除筛选关键字
- `↑` / `↓`：上下移动
- `j` / `k`：上下移动
- `PageUp` / `PageDown`：整页跳转
- `Home` / `End`：跳到首项或末项
- `Enter`：进入当前选中的 session
- `Esc`：退出

## 输出字段说明

每个 session 会展示这些信息：

- `title`
  一般来自 Codex 记录的 `title`，如果缺失则回退到首条用户消息或 session id
- `model`
  例如 `gpt-5.4`、`gpt-5.3-codex`
- `intro`
  默认取首条用户消息，用来快速识别这个 session 的任务意图
- `updated`
  最近更新时间
- `cwd`
  session 对应的工作目录

## 工作原理

### 第一层：读取 SQLite

工具优先读取：

- `~/.codex/state_5.sqlite`

并优先从 `threads` 表提取这些字段：

- `id`
- `title`
- `first_user_message`
- `model`
- `cwd`
- `updated_at`

它不会假定所有字段都一定存在，而是会先做 schema 探测，再构造兼容查询。

### 第二层：降级读取 JSONL

如果数据库不存在、schema 变化过大，或者读取后没有有效 session，工具会继续尝试：

- `~/.codex/sessions/**/*.jsonl`

它会从 session 文件里解析：

- `session_meta`
- `turn_context`
- 首条用户消息

借此恢复最基础的：

- session id
- 模型
- 标题/简介
- 工作目录

## 环境变量

- `CODEX_SESSION_DB_PATH`
  覆盖默认数据库路径
- `CODEX_SESSION_SESSIONS_DIR`
  覆盖默认 session JSONL 目录
- `CODEX_SESSION_CODEX_BIN`
  覆盖默认 `codex` 可执行文件名

示例：

```bash
CODEX_SESSION_DB_PATH=/custom/state.sqlite session
CODEX_SESSION_SESSIONS_DIR=/custom/sessions session --list
CODEX_SESSION_CODEX_BIN=/custom/bin/codex session
```

## 适配性说明

这个工具的设计目标不是绑定某一台机器，而是面向“装了 Codex 的本地环境”做兼容：

- 不写死用户名或绝对 home 目录
- 不依赖系统 `sqlite3`
- 支持不同 Codex schema 的字段探测
- 数据库不可用时还能降级读取 JSONL

但它仍然依赖两件事：

- 本机有 `codex`
- 本机存在 Codex 本地 session 数据

如果目标机器完全没有 Codex 本地数据，这个工具自然无法列出历史 session。

## 故障排查

### 1. 看不到任何 session

优先检查：

- `~/.codex/state_5.sqlite` 是否存在
- `~/.codex/sessions` 是否存在
- 当前机器是否真的跑过 Codex interactive session

### 2. 输入 `session` 后提示找不到 `codex`

说明列表工具本身能运行，但在回车进入 session 时找不到 `codex` 可执行文件。

可以：

- 把 `codex` 放进 `PATH`
- 或设置 `CODEX_SESSION_CODEX_BIN`

### 3. 某些旧 session 信息不完整

这是预期内的兼容现象。不同版本的 Codex 本地数据字段可能不同，所以旧 session 可能只拿到：

- id
- 简介
- 模型的一部分

但只要能定位到 session id，仍然可以恢复进入。

## 开发与发布

测试：

```bash
npm test
```

打包预览：

```bash
npm pack --dry-run
```

正式发布：

```bash
npm publish
```

如果你要发布到自己的 npm scope，可以直接修改 `package.json` 里的 `name`。
