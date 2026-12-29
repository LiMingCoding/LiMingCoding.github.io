---
title: "用 Blood 写 Win11 计算器：从终端 TUI 到原生 GUI 交叉编译"
date: 2026-12-29T08:50:00+08:00
draft: false
slug: blood-win11-calculator
description: "用 Blood 0.0.25 复刻 Win11 默认计算器的完整记录：pkg/tui 与 pkg/ui 两套实现、官方 skill 工作流，以及 Linux 上交叉编译 Windows 原生 GUI 时踩穿 CRT、TLS 目录和 __chkstk 的三个深坑。"
tags:
  - Blood
  - Win11
  - GUI
  - 交叉编译
  - pkg/ui
  - 踩坑
categories:
  - 技术
ShowToc: true
TocOpen: true
---

## 起因

想验证一下 **Blood 0.0.25 在 Windows 11 上的 GUI 能力**，选了个最直观的靶子：复刻 Win11 默认计算器。

Blood 是一门 store-backed 语言，项目由 `package.blood` / `workspace.blood` 描述，能力通过 `caps` 和 `Grant` 显式授权，标准库之外自带 `pkg/tui`（终端 retained-frame TUI）和 `pkg/ui`（原生桌面 GUI）。所以这件事天然分两步：先做一个终端版把计算逻辑和交互跑通，再换 `pkg/ui` 做真正的原生窗口。

最后的结果：Linux 二进制、Windows TUI 版、以及 **Windows 原生 GUI 版 `calc-gui.exe`**（PE32+ GUI，1.4 MB，无第三方 DLL）全部产出，GUI 版已在 Win11 真机验证可正常打开和交互。但最有价值的不是成品，而是 Linux → Win11 GUI 交叉编译路上连着踩的三个 CRT 级深坑——记录一下。

## 1. 先装官方 skill，按它的节奏干活

Blood 官方仓库自带 agent skill（`/root/.blood/toolchains/v0.0.25/share/skill`），里面写了语言速查、常见陷阱和构建门禁。我把它实体复制到 `~/.codebuddy/skills/blood` 和 `~/.trae-cn/skills/blood`（TRAE 国内版不跟随符号链接，必须实体复制）。

核心工作流很朴素：

| 阶段 | 命令 | 目的 |
| --- | --- | --- |
| 内循环 | `blood test` | 改一点测一点，失败立刻回退 |
| 收尾门禁 | `blood check` + `blood lint` + `blood build` | 类型/能力检查、命名与风格、构建 |

{{< alert type="tip" >}}
别上来就写完整程序。Blood 的 `blood test` 支持无头跑 `TestApp` 和 `ui.View` 布局审计，先把状态机和布局测通，再接真实宿主，返工量少很多。
{{< /alert >}}

另外 skill 里明确写着 Windows 10/11 原生构建属于实验性功能，需要 Clang 16+ 和 MSVC C++ Build Tools + Windows SDK——这句话后面会印证得很彻底。

## 2. 终端 TUI 版：先把计算器逻辑做扎实

第一版放在 `pkg/calc`，用 `pkg/tui` 实现一个 Win11 深色风格的终端计算器。包清单声明了它需要的能力和依赖：

```blood
Package {
    name: "calc"
    version: "0.1.0"
    entry: "calc.main"
    caps: [.Env, .Stdio, .Tty]
    ffi: Ffi {}
    deps: [
        Dep { name: "terminal", caps: [.Env], allow_ffi: true }
        Dep { name: "tui", caps: [.Env], allow_ffi: true }
        Dep { name: "ui.tokens" }
    ]
}
```

工作区根 `workspace.blood` 要给传递依赖授权，否则 `tui` 依赖的 `terminal` 会因为缺 `allow_ffi` 卡住：

```blood
Workspace {
    members: ["pkg/**"]
    grants: [
        Grant { via: ["tui", "terminal"], caps: [.Env], allow_ffi: true }
    ]
}
```

### 状态机与布局

核心是一个纯数据结构 `State`，`update` 负责消息转移，`draw` 只负责渲染：

```blood
pub struct State {
    pub display: str = "0",
    pub expression: str = "",
    pub acc: f64 = 0.0,
    pub pending: Option<Op> = .None,
    pub fresh: bool = true,
    pub error: str = "",
    pub hover: u8 = 255u8,
    pub history: Vec<str> = []
    pub last_op: Option<Op> = .None,
    pub last_rhs: f64 = 0.0,
}
```

`last_op` / `last_rhs` 是为了支持 **连续按 `=`**（Win11 计算器的行为：`2 + 3 = = = → 11`）。浮点显示则用 `std.f64.log10` + `std.f64.pow` 把 `0.1 + 0.2` 这类二进制噪声收敛到 12 位小数，避免屏幕上出现 `0.30000000000000004`。

入口走 `tui.Runtime.new<Msg>` + `tui.run`，把 `draw` / `update` / `on_event` 三个回调接进去；`on_event` 处理键盘快捷键，`draw` 按终端尺寸分三档布局（30×16 / 80×24 / 100×40），紧凑档去掉标题和分隔线，保证每个可聚焦控件不被压扁。

### 10 个无头测试与语言坑

写了 10 个测试，覆盖四则运算、连续 `=`、百分比/倒数/平方/平方根、错误恢复、键盘映射、按钮点击与三档布局/焦点审计。过程中把 Blood 的语法脾气摸了个遍：

- **没有 `let mut`**：变量默认不可变，需要可变参数就写函数参数 `mut s: State`。
- **没有 `as` 转换**：字符字面量要直接用 ASCII 数值（`48u8`）或 `(code - 48u32).to_u8()`。
- **`@derive(Copy)` 要显式写**：`enum` / 结构体按值传递时编译器会要求。
- **`dot_call: .Some has no expected type`**：`Option` 需要显式类型标注，如 `let repeat: Option<(Op, f64)> = ...`。
- **borrow 逃逸**：测试 helper 写成 `fn press(mut s: State, msg: Msg) -> State` 会触发 `view_escapes`，改成原地 mutate `fn press(mut s: State, msg: Msg) { let _ = update(mut s, msg) }` 即可。
- **`blood lint` 会抓命名**：`CalcState` 因与包名 stutter 被点名，缩写 `opts` 也被要求改成 `options`。

最终 `blood test pkg/calc/` 10/10 通过，`blood check` 通过，`blood lint pkg/calc/` 0 findings，`blood build --release` 产出 994 KB 的 Linux ELF。

{{< alert type="info" >}}
顺带修了一个入口问题：根 `package.blood` 原来写 `entry: "hello.main"`，在工作区根上下文里会报 `expected exactly one build entry`；改为 `entry: "calc.main"` 后 `blood run` / `blood build` 均正常。
{{< /alert >}}

## 3. 原生 GUI 版：`pkg/ui` 长什么样

第二版是独立项目 `/home/code/win11-calc-gui`，入口非常干净：

```blood
pub fn main() -> u8 {
    provide { ui.WindowHost } {
        ui.app.run("Calculator", 336.0, 540.0, State {}, draw, on)
    }
}
```

`ui.Style` 控制 `bg` / `hover_bg` / `pressed_bg` / `radius` / `corners` / `font`，`v.button_box` 排 6×4 按键网格，蓝色 `=` 强调键就是换一套 style；`v.key` 绑定数字与运算快捷键，`ui.Cmds.quit()` 处理 Ctrl+Q。`ui.app.run` 返回 `0` 表示正常关闭，`2` 表示窗口创建失败。

Windows 后端的实现相当硬核——官方描述是 **Zero-external-DLL Windows native desktop shell**：Win32 + DirectComposition + D3D12 + DirectWrite + IMM32 + UIA，DXIL shader 直接内嵌在 C 源文件里，不依赖任何外部 DLL。

在 Win11 上直接构建很简单：

```powershell
blood pkg add ui --allow-ffi --allow-callback blood_ui_live_relayout_cb
blood build --release -o calc.exe
.\calc.exe
```

但我的目标是**在本机（Linux）就交叉编译出 Win11 原生 GUI exe**，用来验证 Blood 的交叉编译能力。于是开始了硬骨头部分。

## 4. Linux → Win11 GUI 交叉编译：把 CRT 补完整

 Blood 支持 `--target windows-x64`，链接器是 `lld-link`，默认按 MSVC 工具链找 `kernel32.lib` 等导入库。Linux 上没有这些库，我用 Debian 的 `mingw-w64-x86-64-dev` + `mingw-w64-common` 解包到 `/tmp/winpkg`，把 `.a` 导入库软链成 `.lib` 放到 `/tmp/winlibs`，再写一个 `BLOOD_CC` 包装器改写编译参数。

整套垫片叠下来，需要解决这些差异：

| 问题 | 处理 |
| --- | --- |
| `-std=c23` Clang 16 不认 | 包装器改成 `-std=c2x` |
| MinGW `_mingw.h` 在 MSVC target 下把 `__attribute__` 定义为空，破坏 `ui_types.h` 的 `ext_vector_type` ABI 静态断言 | 注入 `-D__GNUC__=4` + `-idirafter`，并用补丁版 `_mingw.h` 跳过对 Clang 的置空 |
| MinGW `d3d12.h` 不含 `d3d12sdklayers.h`、`uiautomationcore.h` 缺三个 Provider 接口 | 在 `/tmp/winshim/inc` 提供 `d3d12.h` 和 `uiautomationcore.h` 垫片 |
| 11 个 `IID_ID3D12*` GUID 未定义 | 从 MinGW 头文件抽出 `DEFINE_GUID` 生成独立 `guids.o` |
| `exp` / `pow` / `ldexp` / `wcsnlen` / `__mingw_vfprintf` 未定义 | 链接 `libmingwex.a` |
| CRT 入口与 `__ms_vsnprintf` / `atexit` / `__mingw_raise_matherr` 缺失 | 手写 `crt.c` + `chkstk.s` 垫片 |
| 产出的是 CUI 而非 GUI | 链接参数加 `-Wl,/SUBSYSTEM:WINDOWS` 与 `-Wl,/ENTRY:mainCRTStartup` |

到这里，`lld-link` 终于吐出了 `ok: built win11calc.main -> calc-gui.exe`。然后，真正的故事才开始。

## 5. 双击没反应：TLS 目录缺失

把 exe 拷到 Win11 双击——**没有任何窗口，也没有任何报错**。GUI 子系统的进程静默崩溃就是这样，连个控制台都没有。

第一反应是给 CRT 垫片加可观测性：`SetUnhandledExceptionFilter` 捕获异常，把启动、退出码、异常代码与地址写进 `%TEMP%\blood_gui_boot.log`，崩溃时弹一个带诊断信息的 MessageBox。这一步非常关键，后面两个坑全靠它定位。

顺手检查 PE 结构时发现了硬伤：

```text
Entry 9  0000000000000000  00000000  Thread Storage Directory [.tls]
```

PE 里有 `.tls` 节（0x280 字节），但 **TLS 目录是空的**。而我在 `crt.c` 里手写了 `unsigned int _tls_index = 0;`。反汇编 Blood 生成的代码可以看到：

```asm
mov    0x15f700(%rip),%eax        # 读 _tls_index
mov    %gs:0x58,%rcx              # TEB.ThreadLocalStoragePointer
mov    (%rcx,%rax,8),%rax         # 取线程局部块
```

Blood 运行时（`__blood_rt_state_get`）和 `pkg/ui` 的 Windows 后端（`tl_win_creating_shell` 等）都大量使用 `_Thread_local`。Windows 加载器只有在 PE 存在 `IMAGE_TLS_DIRECTORY64` 时才会分配 TLS 槽并把真实索引写进 `AddressOfIndex`；目录为空时 `_tls_index` 恒为 0，代码就直接去读写系统 TLS 槽 0，启动瞬间必然崩。

修法是补一个汇编对象，定义 `__tls_start`、`__tls_end`、`_tls_index` 和链接器识别的 `_tls_used`：

```asm
.section .tls,"aw"
.globl __tls_start
__tls_start:
.section .tls$ZZZ,"aw"
.globl __tls_end
__tls_end:
.data
.globl _tls_index
_tls_index: .long 0
.section .rdata,"aw"
.globl _tls_used
_tls_used:
    .quad __tls_start
    .quad __tls_end
    .quad _tls_index
    .quad 0
    .quad 0
    .quad 0
```

链接后 TLS 目录恢复为 40 字节，`StartAddressOfRawData` / `EndAddressOfRawData` 正好框住 `.tls` 节，`AddressOfIndex` 指向 `_tls_index`。同时给链接器加 `-Wl,/MAP:calc-gui.map`，以后任何崩溃地址都能反查函数。

## 6. STATUS_STACK_OVERFLOW：`__chkstk` 读错了寄存器

再运行，终于有弹窗了：

```text
Exception code: 0x00000000000000FD
Address: 0x00007FF77F11AD89
```

`0xFD` 是 `STATUS_STACK_OVERFLOW`。地址低位 `0xAD89` 对照 `calc-gui.map`，正好命中 `__chkstk+0xd` 的栈探测指令 `testl $0,(%r10)`。

原因一句话：**MSVC x64 ABI 里，大栈帧大小通过 `%rax` 传给 `__chkstk`，并且 `__chkstk` 必须保留 `%rax`**，因为调用者紧接着要用它调整 `%rsp`：

```asm
mov    $0x19648,%eax        ; main 的栈帧 ~103 KB
call   __chkstk
sub    %rax,%rsp            ; 依赖 %rax 未被破坏
```

而我的 `chkstk.s` 第一句是 `movq %rcx,%r11`——把 `%rcx` 里的任意值当成了帧大小，探测循环自然一路越界撞上栈保护页。改成 `movq %rax,%r11` 即可，`%rax` 全程不动：

```asm
__chkstk:
    movq %rax, %r11
    movq %rsp, %r10
.Lloop:
    subq $4096, %r10
    testl $0, (%r10)
    subq $4096, %r11
    cmpq $4096, %r11
    ja .Lloop
    subq %r11, %r10
    testl $0, (%r10)
    ret
```

重新生成 GUI 版和 TUI 版两个 exe，Win11 真机再跑——**窗口正常出现，计算器和快捷键全部可用**。

{{< alert type="warning" >}}
**教训**：交叉编译最危险的不是「链接不过」，而是「链接过了但 ABI 错」。链接器只检查符号名，不检查寄存器约定；这类问题必须靠 PE 结构检查 + 崩溃日志 + 符号映射表逐层剥开，不能靠猜。
{{< /alert >}}

## 7. 复盘：这次沉淀下来的几条经验

1. **先让程序自报家门，再排查**。GUI 程序没反应时，与其反复猜测「是不是 D3D12 不支持」「是不是显卡驱动」，不如先加崩溃处理器 + 日志 + 弹窗异常码，让程序自己说出死在哪。定位从 `0xFD` + `0xAD89` 到 `__chkstk` 只用了一分钟。
2. **交叉编译 Windows，TLS 目录和 `__chkstk` 是两个隐形门槛**。只要目标代码（或语言运行时）用了 `_Thread_local` 或 >4 KB 栈帧，缺 `_tls_used` / 错 `__chkstk` 都会静默崩溃，且报错看起来完全不相干。
3. **MinGW 头文件和 MSVC ABI 混用时，`__attribute__` 是关键雷区**。`_mingw.h` 在 `!__GNUC__` 下把 `__attribute__` 置空，会直接改变 Clang 向量类型的字节布局并触发静态断言；用 `-D__GNUC__=4` + 补丁头可以绕开。
4. **Blood 的 `pkg/ui` 确实能产出零外部 DLL 的 Win11 原生桌面程序**，0.x 阶段文档与工具链仍偏实验性，但 D3D12/DirectWrite/UIA 这条链路已经跑通；真机若显卡不支持 D3D12，可以用 `BLOOD_UI_FORCE_WARP=1` 切到软件渲染。

### 交付物速查

| 文件 | 说明 |
| --- | --- |
| `/home/code/blood/pkg/calc/` | 终端 TUI 计算器源码 + 10 个测试 |
| `/home/code/blood/calc` / `calc.exe` | Linux ELF / Windows TUI 版 |
| `/home/code/win11-calc-gui/main.blood` | Win11 原生 GUI 计算器源码 |
| `/home/code/win11-calc-gui/calc-gui.exe` | Windows GUI 版（PE32+ GUI，1.4 MB，真机验证通过） |
| `/home/code/win11-calc-gui/upstream/` | vendored 官方 `pkg/ui` 工作区 |

如果你也在 Linux 上折腾 Blood 的 Windows GUI 交叉编译，希望这三坑能帮你少走点弯路。
