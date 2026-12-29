---
title: "用 Blood 重写 Readest 后端：PostgREST、Edge TTS 与 Rust 同机对比"
date: 2026-12-29T16:40:00+08:00
draft: false
slug: blood-readest-backend
description: "把 Readest 自托管后端从 Rust/Axum 全量移植到 Blood 0.0.25 的完整记录：14 张表、PostgREST 查询解析器、11 个 RPC、分片存储与 Edge TTS WSS 代理；附生产影子验证、10ms 延迟基线与 Rust 同机基准数据。"
tags:
  - Blood
  - Readest
  - Rust
  - 后端重构
  - PostgREST
  - Edge TTS
  - 性能对比
categories:
  - 技术
ShowToc: true
TocOpen: true
---

## 起因：拿一个真实后端检验 Blood

之前用 Blood 0.0.25 复刻了 Win11 计算器并打通了 Windows 原生 GUI 交叉编译，那更像是对语言与工具链的「能力探针」。这次想验证一件更硬的事：**Blood 能不能承载一个真实、有状态、要对接现成客户端的后端服务？**

目标选了自己自托管的 [Readest](https://github.com/readest/readest)：Next.js 16 + Tauri v2 的开源电子书阅读器，后端在 `readest-rs/apps/readest-server`，是 Axum + Tokio + SQLx + SQLite + JWT + Argon2 的典型 Rust 服务。

约束定死三条：

1. **独立仓库**：`LiMingCoding/readest-blood`，不侵入上游 `readest-rs`。
2. **API 契约逐项对齐**：浏览器和 Tauri 客户端零改动。
3. **可平滑切换**：复用同一个 SQLite 文件、同一份 `/etc/readest-server.env`、同一个 `JWT_SECRET`。

最后交付约 5000 行 Blood 代码、34/34 测试通过，并在 CT121 上完成了影子实例真实交互验证与 Rust 同机对比。结论先放在前面：**功能完全对齐，单用户场景下体感无差异；但 Blood 运行时有约 10 ms 固定延迟基线，且单 reactor 并发吞吐约为 Rust 的 1/11，因此生产最终按运维决定保留了 Rust。**

## 1. 先摸清要复刻什么

Rust 后端把路由分成四组：

| 前缀 | 职责 |
|---|---|
| `/auth/v1` | 登录、注册、刷新、当前用户、退出；Argon2id PHC + HS256 JWT |
| `/rest/v1/{table}` | PostgREST 风格 CRUD，14 张表白名单，用户数据隔离 |
| `/rest/v1/rpc/{fn}` | 11 个同步 RPC，含 CRDT 副本合并、收件箱认领、统计回填 |
| `/storage/v1/object/*key` | 对象存储，含 ETag、Range 206、`Content-Range` 分片续传 |
| `/api/tts/edge` | Edge TTS WebSocket 代理，输出 MP3 与词边界头 |

工作量不在「起一个 HTTP 服务」，而在 PostgREST 查询解析、SQLite 类型化映射、迁移兼容、以及 Edge TTS 那条 WebSocket 协议链。

## 2. 按官方 skill 的节奏推进

延续计算器的做法，安装 Blood v0.0.25 官方 agent skill，遵循它的内循环：**改一段 → `blood test` → 再改一段**，收尾跑 `blood check` + `blood lint` + `blood build`。

Blood 以 store 形式管理项目：`workspace.blood` 声明成员，`package.blood` 声明入口、`caps` 和依赖授权。业务包需要的权限写得非常明确：

```blood
Package {
    name: "readest_backend"
    version: "0.1.0"
    entry: "readest_backend.main"
    caps: [.Clock, .Env, .Fs, .Net, .Process, .Random, .Scheduler, .Stdio]
    deps: [
        Dep { name: "http", caps: [.Clock, .Fs, .Net, .Process, .Random, .Scheduler] }
        Dep { name: "bsqlite", caps: [.Clock, .Fs, .Stdio] }
        Dep { name: "jwt" }
    ]
}
```

`pkg/http`、`pkg/bsqlite`、`pkg/jwt` 等官方包直接 vendor 进仓库版本化，避免依赖外部拉取。这也意味着编译器能一路检查到标准库边界。

## 3. 移植过程中真正卡住的地方

### 3.1 线性资源与显式失败

Blood 的 `bsqlite.Database` 和 `http.WsConn` 是线性（linear）值：编译器要求每条路径都必须消费，不能靠 GC 或隐式共享。于是每个请求独立开库，用 `defer` 保证关闭：

```blood
let db = open_db_with_retry(cfg.db_path)?
defer bsqlite.Database.close(move db)
```

失败传播也要显式：`fails { ApiError }` 必须一层层写 `?`，`try { expr? } catch { ... }` 只捕获带 `?` 的表达式。TTS 单独定义了 `TtsError`（因为 `fails { str }` 不合法，`str` 不是 bound 类型）。

### 3.2 语言细节上的一连串摩擦

`str` 没有 `+` 也没有 `.slice`，要写 `"${...}"` 插值和 `full[0u64..frac_end]`；`std.json.Value` 的 `Object` / `List` 内部是 `buf<...>`，遍历必须 `.view_of()`；`std.text.Pair` 的字段是 `before` / `after` 而不是下标。

最隐蔽的一个是 Argon2id PHC 字符串：Blood 插值会把 `$argon2id` 当成变量，必须写成 `"$$argon2id$$v=19$$m=19456,t=2,p=1$$${salt_b64}$$${hash_b64}"`。一开始少了分隔符，注册和登录全部 400。

### 3.3 PostgREST 与 RPC 的语义对齐

几个只有跑真实请求才会暴露的问题：

- 普通列参数（如 `title=eq.My%20Book`）最初被当成查询选项，返回 `PGRST100`，需要按 `parse_op` 构造成过滤条件。
- `Content-Range: 0-0/0` 实际有 1 行，`count(*)` 要用 `query_params` 读取 `.Int(n)`，而不是按字符串长度猜。
- `UPDATE ... RETURNING` 必须用 `returning_params`，用 `query_json` 会让 `claim_inbox_item` 直接 500。
- `complete_inbox_item` 的 SQL 有 4 个参数，数组里误传了 5 个，同样 500。
- `internal()` 与 Rust 风格命名冲突导致 `duplicate_definition`，改名 `rpc_internal()` 解决。

此外，`Accept: application/vnd.pgrst.object+json`、`Prefer: return=representation / count=exact`、`Range`、`x-upsert`、`synced_at` 自动维护都按 Rust 版语义补齐。

### 3.4 生产库迁移记录：影子验证才抓到的坑

单元测试全绿，但影子实例一开真实生产库副本就报 `init_db failed: Error.Constraint`。

原因很实在：生产库是 Rust sqlx 建的，迁移记录表叫 `_sqlx_migrations`（已有 1~4 号版本）；Blood 只看自己的 `_readest_migrations`（空表），于是把 4 个 `CREATE TABLE` 又跑了一遍。

修复方式是在 `init_db` 里读 `_sqlx_migrations`，把 `success = 1` 且版本在 1~4 的记录导入 `_readest_migrations`：

```blood
let sqlx = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '_sqlx_migrations'")?
if sqlx.rows.len() > 0u64 {
    let _ = db.exec("INSERT OR IGNORE INTO _readest_migrations (name, applied_at) SELECT CASE version WHEN 1 THEN '0001_core' WHEN 2 THEN '0002_rest' WHEN 3 THEN '0003_send_to_readest' WHEN 4 THEN '0004_book_shares' END, datetime('now') || 'Z' FROM _sqlx_migrations WHERE success = 1 AND version BETWEEN 1 AND 4")?
}
```

这个坑如果直接在生产切换，会当场把服务打挂。**先影子、再生产** 的流程救了一命。

### 3.5 上线前必须对齐的四个运行时细节

| 项 | Rust 行为 | Blood 补齐方式 |
|---|---|---|
| 默认 CORS | `ALLOWED_ORIGINS` 为空时 `CorsLayer::permissive()` | `CorsConfig.allow_origins` 空列表会拒绝所有来源，必须显式回退 `["*"]` |
| SQLite WAL | 连接池 + `busy_timeout` | 先查 `PRAGMA journal_mode`，仅非 `wal` 时设置；`busy_timeout = 5s`；开库对 `Error.Busy` 做 8 次 10ms 重试 |
| 监听地址 | `READEST_BIND` | 增加 IPv4 解析校验，非法值或非 IPv4 启动失败 |
| 优雅退出 | Tokio signal + drain | `main` 最前面打开 `std.sys.Signals.open([Int, Term])`（signalfd 必须早于 worker 线程），再 `http.serve_on_signals` 排空退出 |

## 4. Edge TTS：把 WebSocket 协议链搬过来

`/api/tts/edge` 是语音朗读的后端代理：GET 列声音，POST 把文本经 Edge 的 WSS 接口合成 MP3。

移植内容：

- 从 Rust `EDGE_TTS_VOICES` 精确提取 140 组语言、310 个声音，支持 `lang` 过滤。
- `Sec-MS-GEC` 令牌：SHA-256 + CS64 word swap + 可逆混合 + wrapping 算术，格式 `<16 hex CS64>-<64 hex SHA256>`；`X-Timestamp` 必须实时 UTC，写死日期会被服务端拒绝。
- WebSocket 帧序列：`speech.config` → `ssml` → `audio.metadata`（词边界）→ 二进制音频帧（前 2 字节大端 header 长度 + MP3）→ `turn.end`。
- 输出 `audio/mpeg`，词边界按 `encodeURIComponent` 编码放入 `x-tts-word-boundaries` 头，超过 8192 字节省略；握手 429 / IO / timeout 做 3 次退避重试。

调试时踩了两个典型坑：一是 `synthesize_edge_at` 里又写了个 `let url = ...` 遮蔽参数，导致连回了真实 Edge 而不是本地 mock；二是本地 mock 的二进制帧前两字节写成 `[2, 0]`，解析出 header_len = 512，音频一直被判为空。改成 `[0, 0, 0xff, 0xfb, ...]` 后全流程跑通。

测试套件里专门写了一个本地 WebSocket mock 服务，用 `accept_nonblocking` 轮询避免和客户端互等，把整条帧序列离线验证完整。

## 5. 生产验证：备份、影子、切换、回退

整个上线过程没有对生产库做写探针：

1. **只读侦察**：确认 CT121 的 54321 端口、DB、storage 路径和环境变量。
2. **在线备份**：`sqlite3 /opt/readest/data/readest.db ".backup '...'"`，同时快照 env 与 systemd unit。
3. **影子隔离验证**：把生产库与 2.9 GB storage 复制到 `/tmp/readest-blood-e2e`，独立端口跑认证、真实数据 CRUD、RPC、storage、TTS 的真实交互；验证完彻底清理，确认生产库 mtime/size 未变化。
4. **切换**：systemd `ExecStart` 改为 `/usr/local/bin/readest-blood`，生产只做 GET/OPTIONS 验证。
5. **用户实测**：双语翻译与语音朗读正常，功能与原来一致。顺带确认翻译链路走 Next.js `/api/google-translate` 的 HK 中转，不依赖这个后端。
6. **回退决策**：性能对比完成后，按运维决定切回 Rust，删除生产上的 `/usr/local/bin/readest-blood`，保留备份与独立仓库。

## 6. 和 Rust 的同机对比

在 CT121（4 核）上用同份生产库副本、同份 storage 样本、同一 Python 客户端和同一个 JWT 做只读对比。先修掉首轮手工签 JWT 导致的 401，改从两实例各自的 `/auth/v1/local` 取真实 token，并验证 **跨实现双向互认均为 200**。

9 组用例（每个 50 次，单位 ms）：

| 用例 | Blood mean/p50/p95 | Rust mean/p50/p95 | B/R |
|---|---|---|---|
| `/auth/v1/health` | 9.82 / 9.63 / 10.59 | 0.74 / 0.73 / 0.83 | 13.25x |
| `/auth/v1/user` | 10.04 / 9.71 / 10.48 | 1.00 / 0.98 / 1.11 | 10.07x |
| `books?select=*&order=book_hash.asc&limit=50` | 11.62 / 11.68 / 12.77 | 3.10 / 3.08 / 3.97 | 3.75x |
| `books` 排序 | 10.21 / 10.03 / 10.74 | 1.95 / 1.94 / 2.30 | 5.24x |
| `books` ilike 过滤 | 10.01 / 9.84 / 10.91 | 1.22 / 1.20 / 1.35 | 8.20x |
| `files?select=*&order=id.asc&limit=50` | 10.88 / 10.47 / 11.64 | 2.60 / 2.65 / 3.13 | 4.18x |
| `rpc/replica_keys_list` | 8.97 / 8.91 / 9.15 | 0.99 / 0.94 / 1.24 | 9.04x |
| 127 KB 封面下载 | 9.64 / 9.29 / 11.51 | 2.19 / 2.13 / 2.68 | 4.41x |
| CORS 预检 | 0.38 / 0.36 / 0.46 | 0.47 / 0.47 / 0.52 | 0.80x |

**9 组用例状态码、响应体长度、JSON 规范化内容全部一致。** 首轮 `books?select=*&limit=50` 曾出现 99332 vs 88492 字节差异，排查发现是未指定 `ORDER BY` 时两边 SQLite 扫描顺序不同：都是 50 行、字段集相同、交集行内容零差异；加上 `order=book_hash.asc` 后逐字节一致，不是查询实现 bug。

| 指标 | Blood | Rust |
|---|---|---|
| 二进制大小 | 6.8 MB | 11 MB |
| 常驻内存 VmRSS | 6616 kB | 5996 kB |
| 冷启动（3 次） | 20–36 ms | 17–23 ms |
| 16 并发 × 300 请求 | 110.9 req/s，p50 142.56 ms | 1221.8 req/s，p50 11.82 ms |

**两个关键结论：**

- **约 10 ms 固定延迟基线**：即使 keep-alive 下打 `/auth/v1/health`，Blood 仍是 10.08 ms，Rust 0.24 ms。各业务用例都落在 8.9–11.6 ms 这条基线上，说明开销不在 SQL/JSON 处理，而在 Blood HTTP reactor 的轮询/唤醒机制（CT121 没装 strace，未进一步追到具体 syscall）。
- **并发差约 11 倍**：Blood 是单 reactor 事件循环，Rust 版 Tokio 能利用 4 核并行。

非致命差异还有：部分错误体字段详略（401 `msg`、PGRST100 `details/hint`）、CORS 预检 204 vs 200（响应头都正确）、响应头大小写与顺序。这些都不影响 Readest 前端。

## 7. 收尾与代码

这次移植证明了 Blood 已经可以完整承载一个真实后端：PostgREST、CRDT RPC、分片存储、Argon2id/JWT、WSS 协议代理都能落地，34/34 测试通过，生产影子验证与用户实测均通过。差距集中在运行时延迟基线和并发模型，属于上游 HTTP reactor 与执行模型的问题，而不是业务表达力。

生产最终保留 Rust，Blood 版本作为独立仓库与完整文档留在 GitHub，随时可以重新构建对照：

- 代码与文档：[github.com/LiMingCoding/readest-blood](https://github.com/LiMingCoding/readest-blood)
- 架构详解：[docs/ARCHITECTURE.md](https://github.com/LiMingCoding/readest-blood/blob/master/docs/ARCHITECTURE.md)

复现测试：

```bash
git clone https://github.com/LiMingCoding/readest-blood.git
cd readest-blood
blood check
blood test pkg/readest-backend/
cd pkg/readest-backend && blood build --release
```