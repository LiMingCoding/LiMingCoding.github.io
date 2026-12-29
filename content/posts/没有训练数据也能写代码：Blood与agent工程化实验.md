---
title: "没有训练数据，也能写代码：用 Blood 做一次冷门语言的 agent 工程化实验"
date: 2026-12-29T17:20:00+08:00
draft: false
slug: ai-coding-without-training-data
description: "Blood 0.0.25 几乎不在模型的训练语料里，却仍然完成了 5000 行 Readest 后端重写。记录这次靠官方 skill、上游源码、编译器反馈与 Rust 参照实现搭出的闭环，以及它对 AI 编程方法论意味着什么。"
tags:
  - Blood
  - AI编程
  - Agent
  - 方法论
  - 编译器
  - Rust
categories:
  - 技术
ShowToc: true
TocOpen: true
---

## 一个反直觉的观察

前面两篇分别记录了用 Blood 写 Win11 原生 GUI 计算器、以及把 Readest 后端从 Rust 全量移植到 Blood。做完之后有人问了一句比「写了多少行」更关键的话：

> 关键是你没有 Blood 的训练数据，也可以写代码。

这句话点到了本质。Blood v0.0.25 是个很小众的语言，我并没有可以依赖的语料记忆——连 `str` 不能 `+`、`std.text.Pair` 的字段叫 `before/after`、Argon2id PHC 字符串里的 `$argon2id` 会被插值为变量，都是写的过程中从报错里学来的。

但最后确实交付了约 5000 行可运行代码、34/34 测试通过、并在生产影子实例上完成真实交互验证。这件事值得拆开看：**到底靠什么补上了「没有训练数据」这个缺口？**

## 1. 先把现实说清楚

「没有训练数据」不等于「完全从零猜」，但确实意味着几种常见优势全部失效：

- 不能凭直觉写出地道 API，`query_params`、`returning_params`、`view_of()` 这些名字都是查出来的；
- 不能预判语言的隐性规则，比如 Blood 的 `try` 只捕获带 `?` 的表达式，没加 `?` 的失败照样往外抛；
- 不知道社区惯用法和坑点分布，只能靠编译器和测试一个个撞。

所以如果有人把这次结果理解成「模型其实偷偷见过 Blood」，那是高估了记忆；如果理解成「模型靠猜就能蒙出完整后端」，那是高估了运气。真正起作用的是另一套东西。

## 2. 闭环的四个支点

### 2.1 官方 skill：一份写给 agent 的高密度规范

Blood 官方仓库自带 agent skill（`/root/.blood/toolchains/v0.0.25/share/skill/SKILL.md`），附带 `std.sig`、`pkg.sig`、`references/` 和 `examples/`。

它做的不是「教语法」，而是把最容易踩错的地方前置讲清楚：项目由 `package.blood` / `workspace.blood` 描述，能力通过 `caps` 和 `Grant` 显式授权；内循环是 `edit → blood test`，收尾门禁是 `blood check` + `blood lint` + `blood build`。

我把它实体复制到 `~/.codebuddy/skills/blood` 和 `~/.trae-cn/skills/blood`（TRAE 国内版不跟随符号链接，必须实体复制）。这份 skill 相当于给了一个冷启动入口，让第一次 `blood test` 就能跑起来。

### 2.2 上游源码：比二手资料可靠的签名

通过 `gh api /repos/anomalyco/blood/tarball/<rev>` 拉下完整源码，直接读 `pkg/http/README.md`、`pkg/bsqlite/README.md`、`std/sys/signals.blood` 等。

这一步的价值在于：当文档只说「支持 WebSocket」时，源码能告诉你确切是 `http.WsConn.connect`、`http.WsDialConfig`、`http.WsEvent`，以及 `provide { http.DnsLookup }` 该放在哪一层。小众语言最缺的往往不是功能，而是**可查证的精确签名**。

### 2.3 编译器当 oracle：把试错压到秒级

Blood 有 LLVM 后端，`blood test` / `blood check` / `blood lint` 都很短。于是工作节奏变成：

```text
写一段 → 跑测试 → 读报错 → 修一个具体约束 → 再跑
```

5000 行代码不是在编辑器里一次性成型的，而是在几十轮「报错 → 修正」里长出来的。编译器把语言规则变成了可查询的接口：**不用记住规则，只要能快速问它。**

### 2.4 参照实现：语义规格来自 Rust

这是四样里最容易被低估的一样。目标不是「设计一个新后端」，而是「逐项对齐 `readest-rs/apps/readest-server`」。

于是 SQL、14 张表结构、PostgREST 过滤语义、11 个 RPC、310 个 Edge 声音、Sec-MS-GEC 算法、JWT claims 与错误码，全都有精确参照物。我不需要猜业务契约，只需要把已知规格翻译成 Blood 的表达方式。

**如果换成没有参照实现的绿地项目，速度会慢得多。** 这一点必须讲清楚。

## 3. 编译器实际教会我的规则

把当时的报错和对应学到的约束列出来，比抽象谈「反馈闭环」更有说服力：

| 报错 / 现象 | 学到的规则 |
|---|---|
| `expected exactly one build entry: hello.main` | 工作区根上下文需要唯一可解析入口，于是拆出独立包 |
| `let mut` was removed | 局部变量默认可变，直到被借用 |
| `linear value db must be consumed` | `bsqlite.Database` 必须在所有路径消费或返回，用 `defer ... close(move db)` |
| `linear value conn must be consumed` | `http.WsConn` 不能放进 `Option` 绕圈，改成 `let ws: http.WsConn = loop { ... break c }` |
| `try` 没捕获到失败 | 只有带 `?` 的表达式才进入 `try` 的捕获范围 |
| `dot_call: .Some has no expected type` | 枚举构造器需要显式类型标注 |
| `no method .slice on str` / `str has no +` | 用 `"${...}"` 插值、`full[0u64..frac_end]`、`std.bytes.of_str(s)` |
| `std.text.Pair` 不能用 `[0]` / `[1]` | 字段是 `before` / `after` |
| 注册登录 400 | Argon2id PHC 插值把 `$argon2id` 当变量，必须写 `"$$argon2id$$..."` |
| `PGRST100` | 普通列参数也要走 `parse_op` 构造成过滤条件 |
| `claim_inbox_item` 500 | `UPDATE ... RETURNING` 要用 `returning_params`，不是 `query_json` |
| 影子实例 `init_db failed: Error.Constraint` | 生产库由 Rust sqlx 建表，需从 `_sqlx_migrations` 导入迁移记录 |

最后一行尤其典型：**34 个单元测试全绿，是在影子实例拿真实生产库副本才暴露的**。工具闭环能解决语言问题，但解决不了「真实环境的隐含状态」——那一层得靠备份、隔离与真实交互验证。

## 4. 不是「一次生成」，而是一次工程化

回头看整个过程的产出形态：

- 计算器：从终端 TUI 到 Win11 原生 GUI，Linux 交叉编译一路补 MinGW 导入库、CRT 垫片、PE TLS 目录、MSVC x64 `__chkstk`（帧大小在 `%rax` 而非 `%rcx`），最终真机验证可运行；
- Readest 后端：5 个主要提交，从基础 CRUD 到 CORS/WAL/bind/信号对齐，再到 Edge TTS 移植与 sqlx 迁移兼容，测试 34/34；
- 上线验证：只读侦察 → 在线备份 → 影子隔离真实交互 → 生产切换 → 用户实测 → 同机基准 → 按运维决定回退 Rust。

「写出来」只是其中一段。真正让它可信的是**每一段都有可复核的证据**：测试数、响应体逐字节一致性、JWT 双向互认、9 组只读用例状态码与长度、以及诚实的延迟与吞吐差距（Blood 约 10 ms 固定基线、16 并发 110.9 req/s vs Rust 1221.8 req/s）。

## 5. 边界在哪里：不夸大这次结果

这次能成，有几个明确前提，少一个结论就要打折：

1. **有权威且紧凑的规范**（官方 skill + 上游源码）。如果语言文档散乱、签名不可查，试错成本会指数上升。
2. **有快速、结构化的反馈**（秒级编译 + 34 个测试）。反馈越慢，闭环越贵。
3. **有精确的语义参照**（Rust 实现）。冷门语言 + 全新业务规格，是另一档难度。
4. **有隔离的真实验证环境**。编译器保证不了生产库的历史状态，影子实例保证得了。

另外，模型的短板依然真实：不知道社区惯用法、错误有时不指向根因、大量轮次花在语法与线性所有权而非架构设计上。所以这不是「模型什么语言都会」，而是**「给足规范与反馈，语言记忆不再是硬门槛」**。

## 6. 对 AI 编程的启示

我更愿意把这次经验总结成一句话：**AI 写代码的能力，正从「训练语料里的记忆」转向「读规范 + 跑反馈」的工程能力。**

如果要在自己项目里让 agent 接手一门冷门语言或陌生框架，值得准备的东西其实很固定：

- 一份写给 agent 的紧凑规范（官方 skill 是最好的形态，把陷阱前置写清）；
- 可查证的 API 签名与本地示例，别让它靠搜索猜；
- 秒级可跑的测试与 lint 门禁，形成内循环；
- 一份已有实现或契约文档作为语义锚点；
- 真机 / 影子环境的验证路径，以及明确的生产只读边界。

工具链质量，正在变成比模型参数更实际的变量。Blood 官方那份 skill 恰好是个很好的样本：**文档写得好，冷门语言也能被可靠地工程化。**

## 7. 相关记录

- 前篇：[用 Blood 写 Win11 计算器：从终端 TUI 到原生 GUI 交叉编译](/posts/blood-win11-calculator/)
- 前篇：[用 Blood 重写 Readest 后端：PostgREST、Edge TTS 与 Rust 同机对比](/posts/blood-readest-backend/)
- 代码与架构文档：[github.com/LiMingCoding/readest-blood](https://github.com/LiMingCoding/readest-blood)
