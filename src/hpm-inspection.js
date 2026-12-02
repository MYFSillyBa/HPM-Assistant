'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { createOpenOcdPlan } = require('./hpm-hardware');
const { readHpmElf } = require('./hpm-elf');

const exec = promisify(execFile);
const skippedTarget = { status: 'skipped', message: '尚未请求连接目标。' };
const address = value => `0x${value.toString(16).padStart(8, '0')}`;

async function windowsProbes() {
    if (process.platform !== 'win32') {
        return { status: 'unknown', devices: [], message: '当前系统没有 Windows 探针枚举接口。' };
    }
    const pnputil = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'pnputil.exe');
    try {
        const { stdout } = await exec(pnputil, ['/enum-devices', '/connected'], { windowsHide: true, timeout: 5000 });
        const devices = [];
        // Device IDs and the CMSIS-DAP product label are ASCII in localized PnPUtil output.
        for (const block of stdout.split(/(?:\r?\n){2,}/)) {
            const id = /^[^\r\n:]+:\s*((?:USB|HID)\\[^\r\n]+)$/im.exec(block)?.[1]?.trim();
            if (!id) continue;
            const product = /^[^\r\n:]+:[ \t]*([^\r\n]*(?:CMSIS[-_ ]?DAP|DAPLink)[^\r\n]*)$/im.exec(block)?.[1]?.trim();
            if (product || /^USB\\VID_0D28&PID_0204(?:[&\\]|$)/i.test(id)) devices.push({ name: product || 'Arm DAPLink', id });
        }
        return devices.length ? { status: 'ok', devices, message: 'Windows 已枚举 CMSIS-DAP / DAPLink 设备接口。' } :
            { status: 'unknown', devices, message: 'Windows 没有枚举到可识别的 CMSIS-DAP / DAPLink 设备接口。' };
    } catch (error) {
        return { status: 'unknown', devices: [], message: error.killed ? 'Windows 探针枚举超时。' : `Windows 探针枚举失败：${error.stderr?.trim() || error.message}` };
    }
}

async function staticFlash(boardConfig) {
    if (!boardConfig) {
        return { status: 'failed', banks: [], message: '缺少板卡 OpenOCD 配置，无法确定 Flash bank。' };
    }
    const content = await fs.readFile(boardConfig, 'utf8');
    const declarations = content.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    const banks = declarations.map(line => /^flash\s+bank\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/.exec(line)).filter(Boolean)
        .map(([, name, driver, origin, size]) => ({ name, driver, origin: /^0x[\da-f]+$/i.test(origin) ? Number(origin) : null, size: /^0x[\da-f]+$/i.test(size) ? Number(size) : null }));
    if (banks.length) {
        return { status: 'ok', banks, message: '板卡配置含 Flash bank 声明。此步骤只检查脚本。' };
    }
    if (!declarations.length) {
        return { status: 'failed', banks, message: `${boardConfig} 仅含注释或空行，缺少 Flash bank。` };
    }
    return { status: 'unknown', banks, message: '板卡脚本未发现直接的 Flash bank 声明，可能由其他 Tcl 文件定义。' };
}

async function inspectProbe(environment, board, { connect = false, timeoutMs = 10000, ...options } = {}) {
    const enumeration = windowsProbes();
    let plan;
    let flash;
    try {
        plan = await createOpenOcdPlan(environment, board, { ...options, mode: 'inspection' });
        flash = await staticFlash(plan.boardConfig);
    } catch (error) {
        return {
            script: { status: 'failed', message: error.message }, probe: await enumeration, target: skippedTarget,
            flash: { status: 'skipped', banks: [], message: '需要有效的 OpenOCD 配置才能检查 Flash bank。' },
        };
    }
    const { probeConfig, socConfig, boardConfig } = plan;
    const paths = { probeConfig, socConfig, boardConfig };
    const probe = await enumeration;
    if (!connect) {
        return { script: { status: 'ok', message: '已找到探针和 SoC 配置文件。', ...paths }, probe, target: skippedTarget, flash };
    }

    let result;
    let failure;
    try {
        result = await exec(plan.executable, plan.args, { cwd: plan.cwd, env: plan.env, windowsHide: true, timeout: timeoutMs });
    } catch (error) {
        result = error;
        failure = error.killed ? 'OpenOCD 连接自检超时。' : error.message;
    }
    const output = `${result.stdout || ''}\n${result.stderr || ''}`.trim();
    const scriptsLoaded = /^\s*HPM inspection scripts loaded\s*$/m.test(output);
    const examined = /^\s*HPM inspection target examined\s*$/m.test(output);
    const adapter = examined || /CMSIS-DAP(?:v2|:).*?(?:JTAG supported|cJTAG supported|FW Version|Interface Initiali[sz]ed)/i.test(output);
    if (scriptsLoaded) {
        const banks = [...output.matchAll(/#\d+\s*:\s*(\S+)\s+\(([^)]+)\)\s+at\s+(0x[\da-f]+),\s+size\s+(0x[\da-f]+)/gi)]
            .map(([, name, driver, origin, size]) => ({ name, driver, origin: Number(origin), size: Number(size) }));
        flash = banks.length ? { status: 'ok', banks, message: 'OpenOCD 已解析 Flash bank。此步骤未读取 Flash 芯片。' } :
            { status: 'failed', banks, message: flash.status === 'failed' ? flash.message : 'OpenOCD 配置未声明任何 Flash bank。' };
    }
    return {
        script: { status: scriptsLoaded ? 'ok' : 'failed', message: scriptsLoaded ? 'OpenOCD 已加载探针和目标配置。' : 'OpenOCD 未完成配置加载。', ...paths },
        probe: adapter ? { ...probe, status: 'ok', message: 'OpenOCD 已识别 CMSIS-DAP / DAPLink 接口。' } : probe,
        target: examined ? { status: 'ok', message: 'OpenOCD 已检查 HPM RISC-V 目标。' } :
            { status: 'failed', message: failure || 'OpenOCD 未成功检查 HPM RISC-V 目标。' },
        flash, output,
    };
}

function mergedRanges(ranges) {
    const combined = [];
    for (const [start, end] of ranges.sort((left, right) => left[0] - right[0])) {
        const previous = combined.at(-1);
        if (previous && start <= previous[1]) previous[1] = Math.max(previous[1], end);
        else combined.push([start, end]);
    }
    return combined;
}

const rangeSize = ranges => mergedRanges(ranges).reduce((total, [start, end]) => total + end - start, 0);

function readGnuMap(source, sections) {
    const regions = [];
    const objects = new Map();
    const sectionsByName = new Map(sections.map(section => [section.name, section]));
    let mode;
    let outputSection;
    let wrappedInput = false;
    for (const line of source.split(/\r?\n/)) {
        const text = line.trim();
        if (text === 'Memory Configuration') { mode = 'regions'; continue; }
        if (text === 'Linker script and memory map') { mode = 'sections'; continue; }
        if (text === 'Cross Reference Table') break;
        if (mode === 'regions') {
            const row = /^(\S+)\s+(0x[\da-f]+)\s+(0x[\da-f]+)(?:\s+\S+)?$/i.exec(text);
            if (row && row[1] !== '*default*' && Number(row[3])) regions.push({ name: row[1], origin: Number(row[2]), length: Number(row[3]) });
        }
        if (mode !== 'sections' || !text) continue;
        if (/^\./.test(line)) {
            outputSection = sectionsByName.get(text.split(/\s+/, 1)[0]);
            wrappedInput = false;
            continue;
        }
        if (!outputSection || !/^\s/.test(line)) continue;
        const item = /^(?:\.[^\s]+|COMMON)\s+(0x[\da-f]+)\s+(0x[\da-f]+)\s+(.+)$/i.exec(text) ||
            (wrappedInput && /^(0x[\da-f]+)\s+(0x[\da-f]+)\s+(.+)$/i.exec(text));
        wrappedInput = /^(?:\.[^\s]+|COMMON)$/.test(text);
        if (!item) continue;
        const [, at, size, input] = item;
        if (!/\.(?:obj|o|lo)(?:\)|$)/i.test(input)) continue;
        const start = Number(at);
        const end = start + Number(size);
        if (start < outputSection.vma || end > outputSection.vma + outputSection.size || end <= start) continue;
        if (!objects.has(input)) objects.set(input, []);
        objects.get(input).push([start, end]);
    }
    return { regions, objects: [...objects].map(([name, ranges]) => ({ name, size: rangeSize(ranges) })) };
}

function regionUsage(regions, sections) {
    const occupied = sections.flatMap(({ vma, lma, size }) => lma !== null && lma !== vma ? [[vma, vma + size], [lma, lma + size]] : [[vma, vma + size]]);
    const declared = [...regions].sort((left, right) => left.length - right.length);
    const allocation = new Map(regions.map(region => [region, []]));
    const remaining = [];
    for (const [start, end] of mergedRanges(occupied)) {
        const bounds = new Set([start, end]);
        for (const { origin, length } of regions) {
            if (origin > start && origin < end) bounds.add(origin);
            if (origin + length > start && origin + length < end) bounds.add(origin + length);
        }
        const sorted = [...bounds].sort((left, right) => left - right);
        for (let index = 0; index + 1 < sorted.length; index++) {
            const segment = sorted.slice(index, index + 2);
            const region = declared.find(({ origin, length }) => segment[0] >= origin && segment[1] <= origin + length);
            (allocation.get(region) ?? remaining).push(segment);
        }
    }
    return [
        ...regions.map(region => ({ ...region, used: rangeSize(allocation.get(region)) })),
        ...mergedRanges(remaining).map(([origin, end]) => ({ name: `ELF ${address(origin)}`, origin, length: null, used: end - origin })),
    ];
}

async function analyzeFirmware(_environment, { elf, map } = {}) {
    const image = await readHpmElf(elf);
    const mapPath = path.resolve(map || path.join(path.dirname(image.elf), `${path.parse(image.elf).name}.map`));
    let text;
    const notes = [];
    try {
        text = await fs.readFile(mapPath, 'utf8');
    } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    const { regions, objects } = text === undefined ? { regions: [], objects: [] } : readGnuMap(text, image.sections);
    if (!regions.length) notes.push('缺少 GNU Map 内存区域信息，容量未知。区域使用量来自 ELF 已分配地址。');
    if (!objects.length) notes.push('没有可归属到目标文件的 Map 输入区段。');
    if (!image.symbols.length) notes.push('ELF 中没有可统计大小的函数或变量符号。');
    const largest = (left, right) => right.size - left.size || left.name.localeCompare(right.name, 'en');
    return {
        elf: image.elf, map: text === undefined ? undefined : mapPath, regions: regionUsage(regions, image.sections),
        sections: image.sections, symbols: image.symbols.sort(largest).slice(0, 50), objects: objects.sort(largest).slice(0, 50), notes,
    };
}

const exceptions = new Map([
    [0, '取指地址未对齐'], [1, '取指访问异常'], [2, '非法指令'], [3, '断点'],
    [4, '加载地址未对齐'], [5, '加载访问异常'], [6, '存储 / AMO 地址未对齐'], [7, '存储 / AMO 访问异常'],
    [8, '用户态环境调用'], [9, '监管态环境调用'], [10, '虚拟监管态环境调用'], [11, '机器态环境调用'],
    [12, '取指缺页'], [13, '加载缺页'], [15, '存储 / AMO 缺页'], [16, '双重陷阱'], [18, '软件检查异常'], [19, '硬件错误'],
    [20, '取指访客缺页'], [21, '加载访客缺页'], [22, '虚拟指令异常'], [23, '存储 / AMO 访客缺页'],
]);
const interrupts = new Map([
    [1, '监管态软件中断'], [3, '机器态软件中断'], [5, '监管态定时器中断'], [7, '机器态定时器中断'],
    [9, '监管态外部中断'], [11, '机器态外部中断'], [12, '监管态访客外部中断'], [13, '计数器溢出中断'],
]);

function rv32Register(value, name) {
    const input = String(value ?? '').trim();
    if (!/^(?:0x[\da-f]+|-?\d+|[\da-f]*[a-f][\da-f]*)$/i.test(input)) throw new Error(`${name} 需要 RV32 十六进制或十进制整数。`);
    const parsed = BigInt(/^(?:0x|-?\d+$)/i.test(input) ? input : `0x${input}`);
    if (parsed < -0x80000000n || parsed > 0xffffffffn) throw new Error(`${name} 超出 RV32 寄存器范围。`);
    return Number(BigInt.asUintN(32, parsed));
}

async function sourceFrames(environment, elf, pc, evidence) {
    const compiler = environment.compiler ?? environment.gdb;
    const targetTool = compiler?.replace(/-(?:gcc|clang|gdb)(\.exe)?$/i, '-addr2line$1');
    const candidates = [environment.addr2line, targetTool !== compiler ? targetTool : undefined];
    if (compiler) candidates.push(path.join(path.dirname(compiler), process.platform === 'win32' ? 'llvm-addr2line.exe' : 'llvm-addr2line'));
    for (const tool of new Set(candidates.filter(Boolean))) {
        try {
            const { stdout } = await exec(tool, ['-f', '-C', '-i', '-e', elf, address(pc)], { windowsHide: true, env: environment.env, timeout: 5000 });
            const lines = stdout.trim().split(/\r?\n/);
            const frames = [];
            for (let index = 0; index + 1 < lines.length; index += 2) {
                const location = /^(.*):(\d+|\?)(?:\s.*)?$/.exec(lines[index + 1]);
                const fn = lines[index] === '??' ? undefined : lines[index];
                const file = location?.[1] && location[1] !== '??' ? location[1] : undefined;
                if (fn || file) frames.push({ function: fn, file, line: Number(location?.[2]) || undefined });
            }
            if (!frames.length) evidence.push('RISC-V addr2line 无法从此 ELF 解析 mepc 的函数或源码行。');
            return frames;
        } catch (error) {
            if (error.code === 'ENOENT') continue;
            evidence.push(`RISC-V addr2line 执行失败：${error.stderr?.trim() || error.message}`);
            return [];
        }
    }
    evidence.push('未找到 RISC-V addr2line，使用 ELF 区段和符号定位。');
    return [];
}

async function analyzeFault(environment, { elf, mcause, mepc, mtval } = {}) {
    const cause = rv32Register(mcause, 'mcause');
    const pc = rv32Register(mepc, 'mepc');
    const trapValue = mtval === undefined || mtval === null || mtval === '' ? undefined : rv32Register(mtval, 'mtval');
    const interrupt = Boolean(cause >>> 31);
    const code = cause & 0x7fffffff;
    const description = (interrupt ? interrupts : exceptions).get(code) ?? (interrupt ? '未识别的中断号' : '未识别的同步异常号');
    const image = await readHpmElf(elf);
    const evidence = [];
    const section = image.sections.find(({ vma, size, executable }) => executable && pc >= vma && pc < vma + size);
    if (section) evidence.push(`mepc 落在 ELF 的 ${section.name} 可执行区段内。`);
    else evidence.push('mepc 未落在此 ELF 的可执行区段内。');
    const symbol = image.symbols.find(({ address, size, kind }) => kind === 'function' && pc >= address && pc < address + size);
    if (symbol) evidence.push(`ELF 函数 ${symbol.name} 起始于 ${address(symbol.address)}。`);
    if (!interrupt && trapValue) {
        if ([0, 1, 3, 4, 5, 6, 7, 12, 13, 15, 20, 21, 23].includes(code)) evidence.push(`mtval 可能记录触发异常的地址 ${address(trapValue)}。`);
        else if (code === 2) evidence.push(`mtval 可能记录部分或全部非法指令编码 ${address(trapValue)}。`);
    }
    if (trapValue === 0) evidence.push('mtval 为 0，规范允许实现不提供额外的陷阱信息。');
    const frames = await sourceFrames(environment, image.elf, pc, evidence);
    return { elf: image.elf, mcause: address(cause), mepc: address(pc), mtval: trapValue === undefined ? undefined : address(trapValue), interrupt, code, description, frames, evidence };
}

module.exports = { inspectProbe, analyzeFirmware, analyzeFault };
