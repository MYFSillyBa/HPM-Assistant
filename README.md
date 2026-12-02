# HPM助手

HPM助手是面向先楫 HPMicro RISC-V 工程的 VS Code 扩展。它把 HPM SDK 的板卡与例程选择、CMake 配置、编译、DAPLink 烧录和 GDB 调试放在同一个工作台。

[下载最新版 VSIX](https://github.com/MYFSillyBa/HPM-Assistant/releases/latest)

## 安装和打开

1. 从 GitHub Releases 下载 `hpm-assistant-*.vsix`。
2. 在 VS Code 按 `Ctrl+Shift+P`，运行 **Extensions: Install from VSIX...**，选择刚下载的文件。
3. 打开 HPM 工程文件夹，点击左侧活动栏的 **HPM助手** 芯片图标，然后打开 **工作台**。

需要 VS Code 1.85 或更新版本。首次使用时，在 **开发环境 → SDK 和工具链** 选择包含 `cmd_params.yaml` 的 HPM SDK 环境目录，也可填写 VS Code 设置 `hpmAssistant.sdkEnv`。页面会加载 SDK、RISC-V 工具链、CMake、Ninja 和 Python 的路径。可在工具路径区域指定自定义位置。 [HPM SDK](https://github.com/hpmicro/hpm_sdk)

## 工作台

| 页面 | 用途 |
| --- | --- |
| 工作台 | 查看工程、开发板、构建配置及当前 ELF，分别执行编译、烧录和调试。底部 **查看输出** 打开 VS Code 输出面板。 |
| 工程管理 | 选择 SDK 例程或自定义应用与板卡，设置构建类型、Debug/Release、链接脚本和输出目录，预览源码登记。 |
| 开发环境 | 选择 SDK 环境和工具链，打开本地 SDK 文档。 |
| 调试诊断 | 配置 DAPLink / CMSIS-DAP、OpenOCD 脚本和 GDB 端口，按需启动或停止 OpenOCD GDB Server。 |

### 编译、烧录和调试

1. 在 **工程管理 → 构建与输出** 选择目标板卡、应用、固件类型和输出目录。开发调试可选择 `ram`，烧录 Flash 可选择板卡支持的 Flash 类型，例如 `flash_xip`。
2. 点击 **编译**。插件使用 HPM SDK 的 CMake 和 Ninja，编译结束后工作台显示当前配置的 ELF。**生成工程** 可以单独执行 CMake 配置，并按应用支持情况生成 SEGGER 或 IAR 工程。
3. 点击 **烧录**。插件从当前 CMake 配置选取已有 ELF，确认板卡、固件和脚本后，由 OpenOCD 执行烧录、校验和复位。
4. 点击 **调试**。调试需要 Microsoft C/C++ 扩展（`ms-vscode.cpptools`）和 SDK 的 RISC-V GDB。RAM 调试将现有 ELF 下载到 RAM，Flash 调试使用与板上固件匹配的现有 ELF。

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

## 验证范围

已在 Windows 上用 HPM SDK 1.13.0 验证 VS Code 工作台、CMake 预览、官方 `hello_world` 构建，以及自定义板工程的 RAM 和 Flash 构建。实板烧录和断点调试仍待验证，实际可用性取决于板级脚本、探针固件和接线。

## 本地开发

使用 Node.js 24 运行测试和打包。SDK 目录扫描测试需要可从命令行运行的 Python 3 及 PyYAML。

```powershell
npm test
npx --yes @vscode/vsce@4.1.0 package --no-dependencies --skip-license
```

## 相关项目

[auto-CMake · STM32 工程助手](https://github.com/MYFSillyBa/auto-CMake) 是同一作者面向 STM32 的另一个工程。HPM助手的工作台布局参考了它的 VS Code 扩展。
