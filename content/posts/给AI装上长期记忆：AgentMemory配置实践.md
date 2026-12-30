---
title: "给 AI 装上长期记忆：AgentMemory 从配置到全自动捕获的实践"
date: 2026-12-30T18:30:00+08:00
draft: false
slug: agentmemory-setup-guide
description: "AgentMemory v0.9.40 本地记忆系统的完整落地记录：HTTP Streamable MCP 桥接、Bearer 认证、记忆分层（Observation/Session/Memory/Lesson）、服务端自动压缩与反思提炼，以及在 Trae 这类没有 hooks 扩展点的 IDE 里，如何用官方规则注入机制做「软钩子」实现全自动记忆捕获。"
tags:
  - AgentMemory
  - MCP
  - AI编程
  - 长期记忆
  - Trae
  - 工具链
  - 自托管
categories:
  - 技术
ShowToc: true
TocOpen: true
---

## 痛点：AI 会话天生「失忆」

用 AI 编程久了会撞上同一堵墙：**每个会话都是全新的开始**。上个月排查过的编译坑、拍板过的架构决策、刚学到的一条语言特性，换个会话就忘得一干二净。跨 IDE 工具的时候更明显——Trae 里说过的话，在另一个工具里检索不到。

记忆系统要解决的正是这一件事：把「发生过的事实」和「学到的教训」沉淀下来，让未来的任何一次会话都能按语义检索到。这次我选的是 [AgentMemory](https://github.com/agentmemory/agentmemory) v0.9.40，一份完全跑在本地、通过 MCP 协议接入各种 Agent 客户端的记忆服务。

## 1. 部署：一个本地常驻服务

AgentMemory 安装很轻：核心就一条 npx 初始化，把配置模板复制到 `~/.agentmemory/` 并启动守护进程。

```bash
npx -y @agentmemory/agentmemory@latest init   # 生成 ~/.agentmemory/.env
npx -y @agentmemory/agentmemory@latest doctor # 验证 daemon 读到预期的配置
```

跑起来之后就两个核心端口：

| 端口 | 用途 |
|---|---|
| `127.0.0.1:3111` | 内核端点，其中 `/agentmemory/mcp` 是 MCP 服务端（Streamable HTTP） |
| `127.0.0.1:3113` | Viewer：Web 界面，直接看记忆/会话/教训 |

注意 3111 的 MCP 端点是 **POST-only 的 Streamable HTTP**，用 GET 探测会得到 405——这是协议正常行为，不是服务坏了。另外它默认要求 Bearer 认证，secret 存在 `~/.agentmemory/secret`：

```bash
curl -X POST http://127.0.0.1:3111/agentmemory/mcp \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <token>" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'
```

握手成功会回 `serverInfo.name: agentmemory, version: 0.9.40`。

## 2. 关键配置：把「自动消化」打开

真正让记忆系统跑起来的不是安装，而是四个核心开关。都写在 `~/.agentmemory/.env`：

```ini
# 1) 用 LLM 提炼/归纳（否则只有存储没有智能）
AGENTMEMORY_LLM_PROVIDER=openai

# 2) 向量用本地模型，不把内容发到外部 embedding 服务
EMBEDDING_PROVIDER=local

# 3) 自动压缩：长会话结束后自动把观察压成高层记忆
AGENTMEMORY_AUTO_COMPRESS=true
AGENTMEMORY_INJECT_CONTEXT=true

# 4) 反思提炼 + 自动补算历史向量
AGENTMEMORY_REFLECT=true
AGENTMEMORY_VECTOR_BACKFILL=all

# 5) 槽位系统：同类话题可追加到同一槽，避免重复条目刷屏
AGENTMEMORY_SLOTS=true
```

这几个开关决定了一个重要性质：**你只需要负责「写入事实」，压缩、归纳、提炼 lessons 全部由服务端自动完成**。这也是我后面敢把捕获做成全自动的底气。

## 3. 记忆分层：Observation / Session / Memory / Lesson

用了一段时间后，这套模型给我留下很深印象，它其实是一个清晰的信息金字塔：

1. **Observation（观察）**——最底层，任何发生的原始事实：完成了什么任务、改了什么文件、做了什么决策。
2. **Session（会话）**——一次会话产生的观察按主题归组。
3. **Memory（长时记忆）**——AUTO_COMPRESS 在会话结束后把观察压缩成的、可跨会话检索的持久条目。
4. **Lesson（教训）**——REFLECT 从重复模式里提炼出的「规则式短句」，例如 *"Trae 没有 hooks，记忆捕获要走规则注入"*。这是信噪比最高的一层。

Viewer 里每一层都能单独查看。当初打开 `Lessons` 页面看到 "No lessons yet" 时我还以为是 bug，后来才明白：**Lessons 不是等钩子自动灌进来的，而是需要你（或规则里的 AI 代理）在踩坑后主动调 `memory_lesson_save` 保存**，再由服务端反思提炼。

## 4. 接入 IDE：一条 MCP 桥

AgentMemory 提供现成的 MCP 桥，任何支持 MCP 的客户端都能一行接入。我这边在 Trae 的用户级 MCP 配置里加了这个：

```json
{
  "mcpServers": {
    "agentmemory": {
      "command": "npx",
      "args": ["-y", "@agentmemory/mcp"],
      "env": {
        "AGENTMEMORY_URL": "http://127.0.0.1:3111",
        "AGENTMEMORY_FORCE_PROXY": "1",
        "START_MCP_TIMEOUT_MS": "60000",
        "RUN_MCP_TIMEOUT_MS": "60000"
      }
    }
  }
}
```

一个容易踩的坑：配置文件里的顶层键名是 **`mcpServers`**（VS Code 生态约定），不是 `servers`。我之前用 `servers` 去解析，好看地读出了一个空列表——而工具其实一直在线。

桥起来之后，IDE 的工具列表里会出现 54 个 `memory_*` 工具。最有用的几个：

| 工具 | 用途 |
|---|---|
| `memory_recall` / `memory_smart_search` | 语义检索历史记忆 |
| `memory_save` | 保存一条 Observation / 决策 |
| `memory_lesson_save` | 保存一条 Lesson（必填参数是 `content`，不是 `title`/`body`） |
| `memory_slot_append` | 往已有槽位追加，同类话题不重复新建 |
| `memory_reflect` / `memory_consolidate` | 手动触发反思 / 跨层归纳 |

## 5. 真正的难点：Trae 没有 hooks，怎么全自动捕获？

记忆系统本身装好之后，下一个需求几乎必然出现：**能不能别让我手动调工具，会话里自动就把记忆存了？**

在 Claude Code 这类客户端上，答案是现成的——`settings.json` 里注册 `UserPromptSubmit` / `PostToolUse` / `SessionStart` 这些 hook，宿主在每个事件点自动回调。但 Trae 走的是 MarsCode 扩展，我反编译扩展本体查了个遍：**没有任何 hooks 事件接口，会话正文加密存储、日志无明文**。传统的「硬钩子」路是死的。

但我不是只有钩子这一种选择。反编译时我发现了 Trae 原生支持的**规则注入机制**：

- 自动扫描工作区 `./.trae/rules/*.md`，把内容注入**每个** AI 会话；
- 自动导入根目录 `AGENTS.md` / `CLAUDE.md`，标记 `ruleBrand=agents` 后强制 `alwaysApply`。

这等于提供了一个「每会话必然生效」的执行点——钩子的语义是「宿主在事件时自动执行代码」，而规则是「LLM 在会话里自律执行指令」。于是我把记忆捕获写成了一条软钩子规则：

```markdown
## 自动记忆捕获协议（AgentMemory Auto-Capture）

1. 会话开始且缺上下文 → 先 memory_recall / memory_smart_search 检索相关记忆
2. 完成任务/修复 Bug → memory_save 写 Observation
3. 踩坑修正/经验教训 → memory_lesson_save 写 Lesson
4. 架构决策 → memory_save 记录决策及理由
5. 同类话题 → memory_slot_append 追加；琐碎回合不写入
```

再在 `AGENTS.md` 末尾放一份同款段落做**双保险**——即使规则目录被清理，常驻规则依然兜底。实测：新开会话后，代理确实会在任务关键节点自动调用 `memory_*` 工具沉淀记忆，跨 IDE 工具也能通过 MCP 检索回来。

## 6. 端到端验证

配置完成后我做了两组实测，确认不是「纸面可用」而是「真正跑通」：

1. **工具层**：`tools/list` 返回 54 个工具；`memory_recall` 按语义命中历史记忆条目；`memory_lesson_save` 成功落库，返回 `lsn_...` 形式的 lesson ID。
2. **自动层**：规则注入的会话里，代理在任务完成后自主调用 `memory_save`，无需任何手动操作；服务端随后在后台自动压缩、提炼，把观察消化成跨会话可检索的长时记忆。

## 7. 记忆落盘：我这条「长期记忆」最终存在哪

配置完毕之后，记忆不是抽象地「存在服务里」，而是落到实打实的磁盘文件上。以这台 Linux 机器为例，整套数据集中在两层目录里：

| 内容 | 路径 |
|---|---|
| 配置（`.env`）与密钥 | `~/.agentmemory/.env`、`~/.agentmemory/secret` |
| 快照 / 备份 | `~/.agentmemory/snapshots/`、`~/.agentmemory/backups/` |
| 实例配置（compose） | `~/.local/share/agentmemory/compose/config/` |
| **记忆主存** | `~/.local/share/agentmemory/state_store.db/` |

主存不是单个数据库文件，而是 iii 引擎的 **file-backed KV 目录**——每个 `.bin` 是一个键，文件名做了 URL 编码（`%3A` 即 `:`）。解码后一眼能看出各层对应关系：

| 层 | 文件名（解码后） | 说明 |
|---|---|---|
| 观察 | `mem:obs:<id>.bin` | 原始捕获的事实 |
| 长时记忆 | `mem:memories.bin` | AUTO_COMPRESS 压缩后的跨会话条目 |
| 教训 | `mem:lessons.bin` | REFLECT 提炼的规则式短句 |
| 会话 / 摘要 | `mem:sessions.bin`、`mem:summaries.bin` | 会话归组与归纳 |
| 槽位 | `mem:slots.bin` | 同类话题追加，避免重复条目 |
| 捕获事件 | `mem:capture:events:*.bin` | hooks 级原始事件流水 |
| 检索索引 | `mem:index:bm25:vec:*.bin` | BM25 + 向量混合索引 |

一个很实在的便利：**`memories.bin` / `lessons.bin` 里是明文 JSON，没有加密**。想绕过 Viewer 直接看内容，`strings` 一把梭：

```bash
cd ~/.local/share/agentmemory/state_store.db
strings mem%3Amemories.bin | head
# 输出即为每条记忆的 JSON：id、content、concepts、files、createdAt ...
```

运行时的另一面是进程编排：服务由 `iii` 的 compose 拉起（`iii:c:agentmemory-3111`），HTTP worker 监听 3111、Viewer 监听 3113，另有一个 49134 的引擎管理端口。记忆始终保持「运行时在内核、持久化在 KV」的关系，**磁盘文件是唯一持久真相**——备份目录和快照就是围绕这一层做的冗余。

> 说明：以上是 Linux 本机的实际布局（XDG 数据目录）。macOS 对应 `~/Library/Application Support/`，Windows 对应 `%LOCALAPPDATA%`，KV 分层与文件名完全一致，换平台无痛迁移。

## 总结：一套可以长期依赖的「记忆基础设施」

这次落地的本质，是把记忆从「云端聊天记录」搬成了「本地、结构化、可检索、自动消化」的第一方数据：

- **存储本地**：服务和向量都在自己机器上，内容不出内网；
- **接入标准**：MCP 是老牌开放协议，一个配置文件接通所有客户端；
- **捕获自动**：宿主没钩子就用规则注入——LLM 自律调用与宿主自动回调殊途同归；
- **提炼智能**：压缩、反思、lesson 提炼全在服务端，写入方只管事实。

如果你也在被「AI 每次会话从头再来」这件事折磨，AgentMemory 这套组合值得试一次。从 npx init 到规则注入全自动捕获，一个下午就能跑通。
