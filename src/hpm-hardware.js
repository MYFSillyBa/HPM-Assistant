'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

const host = '127.0.0.1';
const readinessMarker = 'HPM OpenOCD target ready';
const checkFlashBanks = 'if {![llength [flash list]]} {echo {HPM OpenOCD: the board configuration defined no Flash bank}; shutdown error}';

async function isFile(file) {
    if (!file) {
        return false;
    }
    try {
        return (await fs.stat(file)).isFile();
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
            return false;
        }
        throw error;
    }
}

function buildMemory(buildType) {
    const type = (buildType ?? 'ram').trim().toLowerCase();
    if (/^(?:ram(?:_(?:debug|release))?|debug|release)$/.test(type)) {
        return 'ram';
    }
    if (/^flash_(?:xip(?:_hybrid)?|sdram_xip|(?:sdram_)?(?:uf2|dfu))(?:_(?:debug|release))?$/.test(type)) {
        return 'flash';
    }
    return undefined;
}

function tclValue(value, description) {
    if (/[{}\\\x00-\x1f]/.test(value)) {
        throw new Error(`OpenOCD ${description}包含无法安全传递的字符：${value}`);
    }
    return `{${value}}`;
}

function openOcdPath(file) {
    const normalized = file.split(path.sep).join('/');
    tclValue(normalized, '路径');
    return normalized;
}

function configName(value) {
    return value.endsWith('.cfg') ? value : `${value}.cfg`;
}

function servicePort(service, value) {
    // Older HPM OpenOCD versions only recognize the underscored spelling.
    return `if {[catch {${service} port ${value}}]} {${service}_port ${value}}`;
}

async function createOpenOcdPlan(environment, board, options = {}) {
    const { mode = 'server', buildType, speed, serial, transport = 'jtag' } = options;
    const memory = buildMemory(buildType);
    if (!['flash', 'debug', 'server', 'inspection'].includes(mode)) {
        throw new Error(`未知的 OpenOCD 操作：${mode}`);
    }
    if (mode === 'flash' && memory !== 'flash') {
        throw new Error('烧录需要选择 Flash 构建类型，例如 flash_xip。');
    }
    if (mode === 'debug' && !memory) {
        throw new Error(`当前构建类型无法启动调试：${buildType}。请选择 RAM 或 Flash 构建类型。`);
    }
    if (!['jtag', 'cjtag'].includes(transport)) {
        throw new Error('HPM 的 CMSIS-DAP 配置支持 JTAG 或由探针支持的 cJTAG。');
    }
    if (speed != null && (!Number.isSafeInteger(speed) || speed < 1 || speed > 2147483647)) {
        throw new Error('DAPLink 时钟频率必须为正整数，单位为 kHz。');
    }
    const port = (mode === 'flash' || mode === 'inspection') ? undefined : options.port ?? 3333;
    if (port != null && (!Number.isSafeInteger(port) || port < 1 || port > 65535)) {
        throw new Error('GDB 端口必须是 1 到 65535 之间的整数。');
    }
    const tclPort = port == null ? undefined : options.tclPort;
    if (tclPort != null && (!Number.isSafeInteger(tclPort) || tclPort < 1 || tclPort > 65535 || tclPort === port)) {
        throw new Error('OpenOCD Tcl 端口无效或与 GDB 端口冲突。');
    }
    if (!(await isFile(environment.openocd))) {
        throw new Error('找不到 HPM OpenOCD，请检查 HPM SDK 工具环境。');
    }
    if (mode === 'debug' && !(await isFile(environment.gdb))) {
        throw new Error('找不到 HPM 工具链的 RISC-V GDB。');
    }
    const elf = options.elf && path.resolve(options.elf);
    if ((mode === 'flash' || mode === 'debug') && (!elf || path.extname(elf).toLowerCase() !== '.elf' || !(await isFile(elf)))) {
        throw new Error('找不到构建生成的 ELF 文件，请先编译工程。');
    }

    const sdkScripts = path.join(environment.sdk, 'boards', 'openocd');
    const boardDirectory = board.directory ?? sdkScripts;
    const boardId = board.id ?? board.name;
    const probeConfig = path.join(sdkScripts, 'probes', 'cmsis_dap.cfg');
    if (!(await isFile(probeConfig))) {
        throw new Error(`HPM SDK 缺少 DAPLink 配置：${probeConfig}`);
    }
    let socName = board.openocdSoc;
    if (mode === 'flash' || mode === 'inspection') {
        socName = socName?.replace(/-dual-core(?=\.cfg$|$)/i, '-single-core');
    }
    const socConfig = options.socConfig ? path.resolve(boardDirectory, options.socConfig) :
        socName && path.join(sdkScripts, 'soc', configName(socName));
    if (!(await isFile(socConfig))) {
        throw new Error(`找不到开发板的 OpenOCD SoC 配置：${socConfig ?? board.soc ?? boardId}。请检查板卡的 openocd-soc 或指定 SoC 配置。`);
    }

    const boardConfigPath = options.boardConfig ? path.resolve(boardDirectory, options.boardConfig) :
        boardId && path.join(board.searchPath ? boardDirectory : path.join(sdkScripts, 'boards'), configName(boardId));
    const boardConfig = (await isFile(boardConfigPath)) ? boardConfigPath : undefined;
    const needsFlash = mode === 'flash' || (mode === 'debug' && memory === 'flash');
    if (!boardConfig && (options.boardConfig || needsFlash)) {
        throw new Error(`找不到 OpenOCD 板卡配置：${boardConfigPath ?? boardId}。Flash 烧录和调试需要匹配实际硬件的 Flash 配置。`);
    }
    if (needsFlash) {
        const script = await fs.readFile(boardConfig, 'utf8');
        if (!script.split(/\r?\n/).some(line => line.trim() && !line.trimStart().startsWith('#'))) {
            throw new Error(`OpenOCD 板卡配置 ${boardConfig} 仅包含注释或空行，缺少有效的 Flash bank 配置。`);
        }
    }

    const args = ['-s', sdkScripts];
    if (board.searchPath || options.boardConfig) {
        args.push('-s', boardConfig ? path.dirname(boardConfig) : boardDirectory);
    }
    const openOcdDirectory = path.dirname(environment.openocd);
    const bundledTcl = path.join(openOcdDirectory, 'tcl');
    if (await isFile(path.join(bundledTcl, 'interface', 'cmsis-dap.cfg'))) {
        args.push('-s', bundledTcl);
    }
    args.push('-c', `set TRANSPORT ${transport}`, '-f', openOcdPath(probeConfig), '-f', openOcdPath(socConfig));
    if (boardConfig) {
        args.push('-f', openOcdPath(boardConfig));
    }
    if (tclPort) args.push('-f', openOcdPath(path.join(__dirname, 'hpm-live-openocd.tcl')));
    args.push('-c', `bindto ${host}`, '-c', servicePort('tcl', tclPort ?? 'disabled'), '-c', servicePort('telnet', 'disabled'),
        '-c', servicePort('gdb', port ?? 'disabled'));
    args.push('-c', 'if {![string equal [transport select] $TRANSPORT]} {echo {HPM OpenOCD: the probe did not select the requested transport}; shutdown error}');
    if (mode === 'debug') {
        args.push('-c', 'if {[catch {gdb flash_program disable}]} {gdb_flash_program disable}');
    }
    if (speed != null) {
        args.push('-c', `adapter speed ${speed}`);
    }
    if (serial) {
        args.push('-c', `adapter serial ${tclValue(serial, '探针序列号')}`);
    }
    if (needsFlash) {
        args.push('-c', checkFlashBanks);
    }
    if (mode === 'inspection') {
        args.unshift('-c', 'noinit');
        args.push('-c', 'echo {HPM inspection scripts loaded}; flash banks',
            '-c', 'init; set hpm_target [lindex [target names] 0]; if {$hpm_target ne {} && [${hpm_target} was_examined]} {echo {HPM inspection target examined}}',
            '-c', 'shutdown');
    } else if (mode === 'flash') {
        args.push('-c', `program {${openOcdPath(elf)}} verify reset exit`);
    } else {
        // OpenOCD can open the GDB port even when it cannot examine the RISC-V target.
        args.push('-c', 'init; set hpm_target [lindex [target names] 0]; if {![${hpm_target} was_examined]} {echo {HPM OpenOCD: cannot examine the target}; shutdown error}',
            '-c', `echo {${readinessMarker}}`);
    }
    return {
        executable: environment.openocd, args, cwd: sdkScripts, env: environment.env,
        port, tclPort, elf, probeConfig, socConfig, boardConfig, buildType,
        readinessMarker: port === undefined ? undefined : readinessMarker,
    };
}

async function startGdbServer(plan, { onOutput, timeoutMs = 10000, signal } = {}) {
    if (!plan.port) {
        throw new Error('启动 OpenOCD GDB 服务器需要有效端口。');
    }
    const aborted = () => new Error('已取消 OpenOCD GDB 服务器。');
    if (signal?.aborted) {
        throw aborted();
    }
    const child = spawn(plan.executable, plan.args, {
        cwd: plan.cwd,
        env: plan.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
    });
    const listeningLog = new RegExp(`Listening on port ${plan.port}\\s+for gdb connections`, 'i');
    const tclLog = plan.tclPort && new RegExp(`Listening on port ${plan.tclPort}\\s+for tcl connections`, 'i');
    let listening = false;
    let listeningTcl = !tclLog;
    let initialized = !plan.readinessMarker;
    let startupOutput = '';
    let failure;
    let closed = false;
    let killTimer;
    const exited = new Promise(resolve => {
        child.once('error', error => { failure ??= error; });
        child.once('close', (code, processSignal) => {
            closed = true;
            clearTimeout(killTimer);
            signal?.removeEventListener('abort', cancel);
            resolve({ code, signal: processSignal, ...(failure && { error: failure }) });
        });
    });
    function stop() {
        if (!closed && child.pid && !child.killed) {
            child.kill();
            if (process.platform !== 'win32') {
                killTimer = setTimeout(() => {
                    if (!closed) {
                        child.kill('SIGKILL');
                    }
                }, 500);
            }
        }
        return exited;
    }
    function cancel() {
        failure ??= aborted();
        stop();
    }
    signal?.addEventListener('abort', cancel, { once: true });
    let timeout;
    try {
        await new Promise((resolve, reject) => {
            timeout = setTimeout(() => {
                failure ??= new Error(`等待 OpenOCD GDB 端口 ${plan.port} 就绪超时。`);
                stop();
            }, timeoutMs);
            for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
                let outputTail = '';
                stream.setEncoding('utf8');
                stream.on('data', text => {
                    onOutput?.(text, name);
                    outputTail = (outputTail + text).slice(-8192);
                    startupOutput = (startupOutput + text).slice(-8192);
                    listening ||= listeningLog.test(outputTail);
                    listeningTcl ||= tclLog.test(outputTail);
                    initialized ||= Boolean(plan.readinessMarker && outputTail.includes(plan.readinessMarker));
                    if (listening && listeningTcl && initialized && !failure) {
                        resolve();
                    }
                });
            }
            exited.then(({ code, signal: processSignal, error }) => {
                const reason = error?.message ?? `OpenOCD 在 GDB 服务器就绪前退出（${processSignal ?? `退出码 ${code}`}）。`;
                reject(new Error(`${reason}${startupOutput.trim() ? `\n${startupOutput.trim()}` : ''}`));
            });
        });
    } finally {
        clearTimeout(timeout);
    }
    return { port: plan.port, tclPort: plan.tclPort, exited, stop };
}

function createDebugConfiguration(environment, plan, { cwd, buildType = plan.buildType } = {}) {
    if (!environment.gdb || !plan.elf || !plan.port) {
        throw new Error('启动 VS Code 调试需要 RISC-V GDB、ELF 文件和 GDB 端口。');
    }
    const memory = buildMemory(buildType);
    if (!memory) {
        throw new Error(`当前构建类型无法启动调试：${buildType}。`);
    }
    const postRemoteConnectCommands = [
        { text: '-interpreter-exec console "monitor reset init"', description: '复位并暂停 HPM 目标', ignoreFailures: false },
    ];
    if (memory === 'ram') {
        postRemoteConnectCommands.push({ text: '-target-download', description: '下载 ELF 到 RAM', ignoreFailures: false });
    }
    return {
        name: 'HPM DAPLink 调试',
        type: 'cppdbg',
        request: 'launch',
        program: plan.elf,
        cwd: cwd ?? path.dirname(plan.elf),
        MIMode: 'gdb',
        miDebuggerPath: environment.gdb,
        miDebuggerServerAddress: `${host}:${plan.port}`,
        useExtendedRemote: true,
        externalConsole: false,
        stopAtEntry: true,
        launchCompleteCommand: 'exec-continue',
        setupCommands: [{ text: '-gdb-set mem inaccessible-by-default off', ignoreFailures: false }],
        postRemoteConnectCommands,
    };
}

module.exports = { createOpenOcdPlan, startGdbServer, createDebugConfiguration };
