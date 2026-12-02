# HPM助手

HPM助手是面向先楫 HPMicro RISC-V 工程的 VS Code 扩展。工作台提供源码登记、编译、DAPLink 烧录、GDB 调试、串口与波形，以及固件和运行时诊断。

[下载最新版 VSIX](https://github.com/MYFSillyBa/HPM-Assistant/releases/latest)

## 安装和打开

1. 从 GitHub Releases 下载 `hpm-assistant-*.vsix`。
2. 在 VS Code 按 `Ctrl+Shift+P`，运行 **Extensions: Install from VSIX...**，选择刚下载的文件。
3. 打开 HPM 工程文件夹，点击左侧活动栏的 **HPM助手** 芯片图标，然后打开 **工作台**。

如果 VS Code 中同时显示两个 HPM助手，请按扩展 ID 禁用旧的 `hpm-assistant.hpm-assistant`，使用 `MYFSillyBa.hpm-assistant`。

需要 VS Code 1.85 或更新版本。首次使用时，在 **开发环境 → SDK 和工具链** 选择包含 `cmd_params.yaml` 的 HPM SDK 环境目录，也可填写 VS Code 设置 `hpmAssistant.sdkEnv`。插件通过 JavaScript 读取 SDK 配置和目录。官方 HPM SDK 的 CMake 构建和 IDE 工程生成会调用 SDK 自带的 Python 脚本，所需解释器可在 **SDK 脚本解释器** 指定。 [HPM SDK](https://github.com/hpmicro/hpm_sdk)

## 工作台

| 页面 | 用途 |
| --- | --- |
| 工作台 | 查看工程、开发板、构建配置及当前 ELF，分别执行编译、烧录和调试。底部 **查看输出** 打开 VS Code 输出面板。 |
| 工程管理 | 选择开发板、应用、构建类型、Debug/Release、链接脚本和输出目录，登记源码并查看变更历史。 |
| 开发环境 | 配置 SDK 工具链和 clangd，打开串口终端与信号波形。 |
| 调试诊断 | 检查 DAPLink / CMSIS-DAP、分析 ELF 和 MAP、解析 RISC-V 异常、刷新 FreeRTOS 任务，并打开侧栏「实时变量查看」。 |

### 编译、烧录和调试

1. 在 **工程管理 → 构建与输出** 选择目标板卡、应用、固件类型和输出目录。开发调试可选择 `ram`，烧录 Flash 可选择板卡支持的 Flash 类型，例如 `flash_xip`。
2. 点击 **编译**。插件使用 HPM SDK 的 CMake 和 Ninja，编译结束后工作台显示当前配置的 ELF。**生成工程** 可以单独执行 CMake 配置，并按应用支持情况生成 SEGGER 或 IAR 工程。
3. 点击 **烧录**。插件从当前 CMake 配置选取已有 ELF，确认板卡、固件和脚本后，由 OpenOCD 执行烧录、校验和复位。
4. 点击 **调试**。调试需要 Microsoft C/C++ 扩展（`ms-vscode.cpptools`）和 SDK 的 RISC-V GDB。RAM 调试将现有 ELF 下载到 RAM，Flash 调试使用与板上固件匹配的现有 ELF。

在 HPM 工程编辑器或 HPM 工作台中，可使用 **F8 编译**、**F7 烧录**、**F6 调试**。三个命令各自执行，烧录和调试使用已有的 ELF。GCC 输出中带文件位置的错误、警告和备注会显示在 VS Code **问题** 面板。

HPM 的探针需要支持所选的 JTAG 或 cJTAG 传输模式。自定义板烧录还需要与实际 Flash 布线和容量匹配的 OpenOCD 板级脚本。若提示没有 Flash bank，请在 **调试诊断 → 探针与 GDB** 检查板级脚本。

工程管理也提供 SDK 终端、打开构建目录、SDK 本地化与还原。本地化操作会先确认应用目录，再调用 HPM SDK 自带的 CMake 目标。可在 **运行结果 → 构建日志** 导出日志。

### 源码登记

自定义工程可以按下面的结构组织，也可以直接在 VS Code 打开 `app` 目录。

```text
my-project/
├── app/
│   ├── CMakeLists.txt
│   └── src/
│       ├── main.c
│       └── drivers/
│           └── led.c
└── board/
    ├── CMakeLists.txt
    ├── board.yaml
    └── board.cfg
```

打开 **工程管理 → 源码登记**，点击 **预览 CMake 变更**。确认 VS Code 差异编辑器中的内容后，选择 **应用改动**。插件为每个未登记的 C、C++ 或汇编源文件补一行，原有编译入口和自定义设置保留。

```cmake
sdk_src(src/drivers/led.c)
```

头文件和包含路径由工程管理。工作区有多个 HPM 工程时，可从源码登记页选择其他工程。

### clangd 和变更历史

生成工程后，在 **开发环境 → clangd** 预览配置。插件读取所选构建输出中的 `compile_commands.json`，更新工作区的编译数据库目录和 RISC-V 编译器查询路径，保留其他设置及注释。安装了 clangd 扩展时，生成或编译当前配置后也会提示同步可用的变更。

源码登记和 clangd 的已应用变更保存在插件的本地历史中。通过 **工程管理 → 变更历史** 预览恢复。文件内容在记录后发生变化时，插件会停止恢复并提示检查当前内容。

### 串口与波形

- **串口终端** 支持选择串口、波特率、ASCII 和 HEX、行尾、时间戳和导出日志。
- **信号波形** 支持串口、TCP、UDP 与内置演示数据，解析 JustFloat、FireWater 和 RawData，并可导出采样数据或图像。
- 串口终端和波形使用同一个物理串口时，先断开已有连接，再在另一个面板连接。

### 调试诊断

- **检查脚本与探针** 在 Windows 枚举 CMSIS-DAP USB 探针，并检查 OpenOCD 脚本及板级 Flash bank 定义。**测试目标连接** 单独执行 OpenOCD 目标检查，无须编译或烧录。
- **固件内存与异常** 可分析当前构建或选择其他 RV32 ELF。同名 GNU MAP 提供 Flash、ILM、DLM、SRAM 等地区的容量以及目标文件贡献。输入 `mcause`、`mepc` 和可选 `mtval`，可解析异常或中断，并通过 RISC-V `addr2line` 定位源码。
- **实时变量查看** 使用 HPM助手 启动的调试会话或 GDB Server。连接会检测 RISC-V SBA 和访问宽度，采样期间只走 SBA。侧栏保留结构体、数组、枚举和指针展开，显示核心状态、实际采样率和通信延迟。
- **锁定及验证 ELF**。调试启动时锁定 ELF 副本。单独启动 GDB Server 后，如果选中的构建只有一份 ELF，插件会锁定它。其他情况可以在侧栏 **选项 → 选择 ELF 固件** 为所选核心锁定文件。点击 **校验板上固件** 后，可双击或按 `F2` 修改允许写入的变量。验证失败、Flash、代码、外设与缓存一致性未知的内存均保持写入锁定。
- **缓存与双核**。本地 ILM/DLM 地址依据当前 SoC 的 SDK 定义映射到所选 Core 的系统总线地址。缓存一致性未知的 RAM 显示总线侧读数。项目固件已经为所用核心配置 PMA，且确认 `.noncacheable` 区段确实非缓存时，可启用 `hpmAssistant.liveWatch.nonCacheableConfigured`，允许经过 ELF 区段校验的写入。
- **Live Graph（可选）**。在实时变量侧栏右击数值，选择 **加入实时波形**。变量直接进入 Signal Dock 独立图表，可移除变量、停止采样或导出带实际采样时间的 CSV。无需给固件添加串口发送代码。
- **外设寄存器**。选择和当前 SoC 匹配的 CMSIS-SVD 文件后，按外设读取寄存器并查看位域。带读取副作用的寄存器只在选择 **读取一次** 后读取。工具不提供外设写入。
- **FreeRTOS 任务**支持手动和定时刷新，显示任务状态、优先级和栈地址。使用所选核心带调试信息的 ELF，读取期间列表变化时会报出快照无效。
- **内存查看器**按地址显示 HEX 和 ASCII。写入经过同一套 SoC、核心、固件身份及 ELF 可写区段校验。

## 验证范围

已使用 HPM SDK 1.13.0 的 LED001 RAM 和 XIP 固件验证 ELF、MAP、GDB 符号和异常定位，并在 Windows 验证 CMSIS-DAP 枚举。SBA 回归测试覆盖长连接、访问宽度、双核映射和禁止写入的区段。实板可用性取决于探针、SoC 和固件的缓存配置。自定义板的烧录需要有效的板级 Flash bank 配置。

## 本地开发

使用 Node.js 24 运行测试和打包。波形前端和实时变量侧栏在打包前使用 esbuild 构建，运行时依赖随 VSIX 打包。

```powershell
npm ci --ignore-scripts
npm test
npm run package
```

## 相关项目

HPM助手复用了 auto-CMake 的实时变量侧栏（`live-watch`）、串口和波形模块，参考其 clangd、GCC 诊断与变更历史实现。相关许可随源代码和 VSIX 分发。 [auto-CMake · STM32 工程助手](https://github.com/MYFSillyBa/auto-CMake)
