'use strict';

const net = require('node:net');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { readHpmElf } = require('./hpm-elf');

const limit = 0x1_0000_0000;
const frame = '\x1a';
const maxBlock = 256;
const hex = number => '0x' + number.toString(16);
const includes = (range, start, length) => start >= range.start && start + length <= range.end;
const intersects = (range, start, length) => start < range.end && start + length > range.start;

function decodeSbcs(value) {
    const addressBits = (value >>> 5) & 0x7f;
    const widths = [1, 2, 4].filter((_, i) => value & (1 << i));
    if (value >>> 29 !== 1 || addressBits < 32 || !widths.length) {
        throw new Error('目标未提供插件可用的 RISC-V SBA（需要 RV32 系统地址和 8/16/32 位之一）。');
    }
    return { addressBits, widths };
}

function validateRange(address, length) {
    if (!Number.isInteger(address) || !Number.isInteger(length) || address < 0 ||
        length < 1 || length > 4096 || address + length > limit) throw new Error('RV32 地址或访问长度无效。');
}

function createMemoryPolicy({ misc, linker, sections = [], nonCacheable = false }) {
    const macros = new Map([...misc.matchAll(/^\s*#define\s+(\w+)\s+\(\s*(0x[\da-f]+|\d+)[uUlL]*\s*\)/gmi)]
        .map(([, name, value]) => [name, Number(value)]));
    const aliases = [0, 1].flatMap(core => ['ILM', 'DLM'].flatMap(kind => {
        const start = macros.get(kind + '_LOCAL_BASE');
        const size = macros.get(kind + '_SIZE_IN_BYTE');
        const system = macros.get('CORE' + core + '_' + kind + '_SYSTEM_BASE');
        return Number.isInteger(start) && size > 0 && Number.isInteger(system) && system + size <= limit
            ? [{ core, kind, start, end: start + size, system, size }]
            : [];
    }));
    const regions = [];
    for (const text of linker.split(/\r?\n/)) {
        const match = /^\s*([A-Z][A-Z_\d]*)\s*\([^)]*\)\s*:\s*ORIGIN\s*=\s*(0x[\da-f]+|\d+)\s*,\s*LENGTH\s*=\s*(0x[\da-f]+|\d+)\s*([kKmM])?\b/i.exec(text);
        if (!match) continue;
        const [, raw, origin, size, suffix = ''] = match;
        const name = raw.toUpperCase();
        const start = Number(origin);
        const end = start + Number(size) * ({ k: 1024, m: 1048576 }[suffix.toLowerCase()] ?? 1);
        if (start >= end || end > limit) continue;
        if (/^(?:AXI_SRAM|SRAM|SHARE_RAM|AHB_SRAM|APB_SRAM|NONCACHEABLE_RAM|EXTRAM|SDRAM)(?:\d+)?$/.test(name)) {
            regions.push({ name, start, end });
        }
    }
    // Some official scripts express SDRAM size symbolically. The ELF gives
    // the subset actually allocated by that board's linker configuration.
    for (const match of linker.matchAll(/^\s*(SDRAM|EXTRAM)\s*\([^)]*\)\s*:\s*ORIGIN\s*=\s*(0x[\da-f]+|\d+)\s*,/gmi)) {
        const start = Number(match[2]);
        for (const section of sections) {
            if (section.writable && section.vma >= start && section.vma + section.size <= start + 0x1000_0000) {
                regions.push({ name: match[1], start: section.vma, end: section.vma + section.size });
            }
        }
    }
    const allocated = sections.map(section => ({ ...section, start: section.vma, end: section.vma + section.size }));

    function resolve(core, start, length, mode) {
        validateRange(start, length);
        const onCore = aliases.filter(alias => alias.core === core);
        const local = onCore.find(alias => includes(alias, start, length));
        const system = aliases.find(alias => includes({ start: alias.system, end: alias.system + alias.size }, start, length));
        // An explicit foreign core's TCM alias must not be mistaken for shared RAM.
        if (system && system.core !== core) throw new Error('地址属于另一个核心的本地内存。');
        if (!local && aliases.some(alias =>
            intersects(alias, start, length) ||
            (!system && intersects({ start: alias.system, end: alias.system + alias.size }, start, length)))) {
            throw new Error('访问跨越核心本地内存的边界，或当前核心缺少映射。');
        }
        const tc = local ?? system;
        const region = tc ?? regions.find(candidate => includes(candidate, start, length));
        if (!region) throw new Error('地址不在当前 SoC 已知的 RAM 区域内。');
        const address = local ? local.system + start - local.start : start;
        const vma = system ? system.start + start - system.system : start;
        const sectionAt = predicate => allocated.find(section =>
            predicate(section) && (includes(section, start, length) || (vma !== start && includes(section, vma, length))));
        const coherent = Boolean(tc || (nonCacheable && sectionAt(section => /^\.noncacheable(?:[._]|$)/i.test(section.name))));
        if (mode === 'write') {
            const conflict = allocated.some(section => (section.executable || !section.writable) &&
                (intersects(section, start, length) || (vma !== start && intersects(section, vma, length))));
            if (conflict || !sectionAt(section => section.writable && !section.executable)) {
                throw new Error('写入范围必须完全位于当前 ELF 的可写非执行区段。');
            }
            if (!coherent) throw new Error('此 RAM 的缓存一致性未确认，运行中写入已锁定。');
        }
        return { address, coherent, region: tc ? tc.kind + core : region.name };
    }
    return { resolve };
}

async function loadSoCMemory(sdk, soc) {
    if (!/^HPM[\dA-Z]+$/i.test(soc || '')) throw new Error('请为当前开发板选择有效的 HPM SoC。');
    const directory = path.join(sdk, 'soc', soc.slice(0, -2) + '00', soc.toUpperCase());
    const gcc = path.join(directory, 'toolchains', 'gcc');
    const misc = await fs.readFile(path.join(directory, 'hpm_misc.h'), 'utf8');
    const files = (await fs.readdir(gcc)).filter(name => /^(?:ram|flash[\w-]*)\.ld$/i.test(name));
    const linker = (await Promise.all(files.map(filename => fs.readFile(path.join(gcc, filename), 'utf8')))).join('\n');
    return { misc, linker };
}

class TclSocket {
    constructor(port) {
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('OpenOCD Tcl 端口无效。');
        this.port = port;
        this.tail = Promise.resolve();
        this.buffer = '';
    }

    execute(command) {
        const next = this.tail.then(() => this.exchange(command));
        this.tail = next.catch(() => {});
        return next;
    }

    async exchange(command) {
        if (this.closed) throw new Error('实时调试会话已关闭。');
        if (!this.socket || this.socket.destroyed) {
            await new Promise((resolve, reject) => {
                const socket = this.socket = net.createConnection({ host: '127.0.0.1', port: this.port });
                this.buffer = '';
                socket.setNoDelay(true);
                const timer = setTimeout(() => socket.destroy(new Error('连接 OpenOCD Tcl 超时。')), 2500);
                socket.once('connect', () => { clearTimeout(timer); resolve(); });
                socket.on('error', error => { clearTimeout(timer); reject(error); this.fail(error, socket); });
                socket.on('close', () => {
                    clearTimeout(timer);
                    const error = new Error('OpenOCD Tcl 已断开。');
                    reject(error);
                    this.fail(error, socket);
                });
                socket.on('data', data => {
                    if (this.socket !== socket) return;
                    this.buffer += data.toString('utf8');
                    const end = this.buffer.indexOf(frame);
                    if (end >= 0 && this.reply) {
                        const reply = this.reply;
                        const text = this.buffer.slice(0, end).trim();
                        this.buffer = this.buffer.slice(end + 1);
                        this.reply = undefined;
                        clearTimeout(reply.timer);
                        if (/^OK(?:\s|$)/.test(text)) reply.resolve(text.slice(2).trim());
                        else reply.reject(new Error(text.replace(/^ERR\s*/, '') || 'OpenOCD SBA 访问失败。'));
                    } else if (this.buffer.length > 1_048_576) socket.destroy(new Error('OpenOCD Tcl 响应过大。'));
                });
            });
        }
        const socket = this.socket;
        if (this.closed || socket.destroyed) throw new Error('实时调试会话已关闭。');
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => socket.destroy(new Error('OpenOCD SBA 访问超时。')), 3000);
            this.reply = { timer, resolve, reject };
            socket.write(command + frame);
        });
    }

    fail(error, socket) {
        if (socket !== this.socket || !this.reply) return;
        clearTimeout(this.reply.timer);
        this.reply.reject(error);
        this.reply = undefined;
    }

    close() {
        this.closed = true;
        this.socket?.destroy();
    }
}

class SbaTarget {
    constructor(port, targets, memory, transport = new TclSocket(port)) {
        this.transport = transport;
        this.targets = new Map();
        for (const { core, name } of targets) {
            if (![0, 1].includes(core) || !/^[\w.-]+$/.test(name) || this.targets.has(core)) throw new Error('OpenOCD 核心映射无效。');
            this.targets.set(core, name);
        }
        if (!this.targets.size) throw new Error('当前 OpenOCD 会话未提供可用的 HPM 核心。');
        this.memory = memory;
        this.policies = new Map();
        this.confirmed = new Set();
        this.capabilities = new Map();
    }

    static async open(port, memory) {
        const transport = new TclSocket(port);
        try {
            const list = (await transport.execute('hpm_live_targets')).split(/\s+/).filter(Boolean);
            const targets = list.map(entry => {
                const match = /^([01]):([\w.-]+)$/.exec(entry);
                if (!match) throw new Error('OpenOCD 返回了无法识别的 HPM 核心。');
                return { core: Number(match[1]), name: match[2] };
            });
            return new SbaTarget(port, targets, memory, transport);
        } catch (error) {
            transport.close();
            throw error;
        }
    }

    get cores() { return [...this.targets.keys()].sort(); }

    setPolicy(core, policy) {
        if (!this.targets.has(core)) throw new Error('会话中没有所选核心。');
        this.policies.set(core, policy);
        this.confirmed.delete(core);
    }

    confirmFirmware(core = 0) { this.confirmed.add(core); }

    command(core, action, ...args) {
        const target = this.targets.get(core);
        if (!target) return Promise.reject(new Error('会话中没有所选核心。'));
        return this.transport.execute(['hpm_live', target, action, ...args].join(' '));
    }

    async probe(core) {
        const [sbcs, state] = (await this.command(core, 'probe')).split(/\s+/);
        if (!/^0x[\da-f]{1,8}$/i.test(sbcs) || !/^[a-z-]+$/.test(state ?? '')) throw new Error('SBA 能力响应无效。');
        const caps = { ...decodeSbcs(Number(sbcs)), state, verified: this.confirmed.has(core) };
        this.capabilities.set(core, caps);
        return caps;
    }

    policy(core) { return this.policies.get(core) ?? this.memory; }

    describe(core, address, length, mode = 'read') {
        if (mode === 'write' && !this.confirmed.has(core)) throw new Error('请先验证当前核心的固件身份。');
        return this.policy(core).resolve(core, address, length, mode);
    }

    async rawRead(core, address, length, width) {
        validateRange(address, length);
        const { widths } = this.capabilities.get(core) ?? await this.probe(core);
        if (width && (!widths.includes(width) || length !== width || address % width)) {
            throw new Error('当前 SBA 不支持此寄存器访问宽度或对齐。');
        }
        const bytes = Buffer.alloc(length);
        let position = 0;
        while (position < length) {
            const at = address + position;
            const step = width || [...widths].reverse().find(size => at % size === 0 && length - position >= size);
            if (!step) throw new Error('当前 SBA 不支持此地址的访问宽度。');
            const remaining = length - position;
            const nextLarger = width ? undefined : [...widths].reverse().find(size => size > step && remaining >= size);
            const untilAligned = nextLarger ? (nextLarger - at % nextLarger) % nextLarger : 0;
            const count = Math.max(1, Math.floor(Math.min(remaining, maxBlock, untilAligned || Infinity) / step));
            const samples = (await this.command(core, 'read', hex(at), step, count)).split(/\s+/);
            if (samples.length !== count || samples.some(value =>
                !/^0x[\da-f]{1,8}$/i.test(value) || Number(value) >= 2 ** (8 * step))) throw new Error('OpenOCD 返回了不完整的 SBA 数据。');
            for (const sample of samples) {
                bytes.writeUIntLE(Number(sample), position, step);
                position += step;
            }
        }
        return bytes;
    }

    async read(core, address, length, { kind = 'ram', width } = {}) {
        if (kind === 'register') {
            // Exact single access, authorized by the explicitly selected register.
            if (![1, 2, 4].includes(width) || length !== width || address < 0xe000_0000) throw new Error('外设寄存器地址或宽度无效。');
            return this.rawRead(core, address, length, width);
        }
        const policy = this.policy(core);
        const mapped = policy.resolve(core, address, length, 'read');
        const { widths } = this.capabilities.get(core) ?? await this.probe(core);
        const minimum = widths[0];
        const aligned = address - address % minimum;
        const end = Math.ceil((address + length) / minimum) * minimum;
        if (aligned !== address || end !== address + length) {
            const whole = policy.resolve(core, aligned, end - aligned, 'read');
            return (await this.rawRead(core, whole.address, end - aligned)).subarray(address - aligned, address - aligned + length);
        }
        return this.rawRead(core, mapped.address, length);
    }

    async readMany(core, ranges) {
        if (ranges.length > 256) throw new Error('一次最多采样 256 个变量。');
        const entries = ranges.map(({ address, length }) => ({ address, length }));
        const groups = [];
        const policy = this.policy(core);
        for (const item of [...entries].sort((a, b) => a.address - b.address)) {
            let mapped;
            try { mapped = policy.resolve(core, item.address, item.length, 'read'); }
            catch (error) { item.error = error.message; continue; }
            item.coherent = mapped.coherent;
            const current = groups.at(-1);
            const end = item.address + item.length;
            if (current && mapped.region === current.region && item.address <= current.end + 8 &&
                Math.max(current.end, end) - current.start <= maxBlock) {
                current.end = Math.max(current.end, end);
                current.items.push(item);
            } else groups.push({ start: item.address, end, region: mapped.region, items: [item] });
        }
        for (const group of groups) {
            try {
                const bytes = await this.read(core, group.start, group.end - group.start);
                for (const item of group.items) item.bytes = bytes.subarray(item.address - group.start, item.address - group.start + item.length);
            } catch (error) {
                for (const item of group.items) item.error = error.message;
            }
        }
        return entries;
    }

    async write(core, address, bytes) {
        if (!this.confirmed.has(core)) throw new Error('请先验证当前核心的固件身份。');
        if (!Buffer.isBuffer(bytes) || bytes.length > maxBlock) throw new Error('一次最多写入 256 字节。');
        const mapped = this.policy(core).resolve(core, address, bytes.length, 'write');
        const { widths } = this.capabilities.get(core) ?? await this.probe(core);
        const operations = [];
        for (let i = 0; i < bytes.length;) {
            const at = mapped.address + i;
            const width = [...widths].reverse().find(size => at % size === 0 && bytes.length - i >= size);
            if (!width) throw new Error('当前 SBA 不支持此写入宽度或对齐。');
            operations.push([hex(at), width, hex(bytes.readUIntLE(i, width))]);
            i += width;
        }
        for (const [index, operation] of operations.entries()) {
            if (!this.confirmed.has(core)) throw new Error('固件验证状态已变化，写入已中止。');
            try { await this.command(core, 'write', ...operation); }
            catch (error) {
                if (index === 0) throw error;
                throw new Error('写入可能已部分完成，请重新读取内存。' + error.message, { cause: error });
            }
        }
    }

    async verify(core, pinned, buildType) {
        this.confirmed.delete(core);
        if (!pinned?.elf) throw new Error('请先为当前核心锁定 ELF。');
        const elf = await readHpmElf(pinned.elf);
        const bytes = await fs.readFile(pinned.elf);
        if (hash(bytes) !== pinned.digest) throw new Error('锁定的 ELF 已发生变化。');
        const flash = buildType?.startsWith('flash') ||
            elf.sections.some(section => section.executable && section.vma >= 0x80000000 && section.vma < 0xa0000000);
        const ranges = flash
            ? elf.segments.filter(segment => segment.fileSize && segment.lma >= 0x80000000 && segment.lma + segment.fileSize <= 0xa0000000)
                .map(segment => ({ address: segment.lma, size: segment.fileSize, offset: segment.offset, executable: segment.executable }))
            : elf.sections.filter(section => !section.writable && !section.reserved && Number.isInteger(section.fileOffset))
                .map(section => ({ address: this.policy(core).resolve(core, section.vma, section.size <= 4096 ? section.size : 1, 'read').address,
                    size: section.size, offset: section.fileOffset, executable: section.executable, vma: section.vma }));
        if (!ranges.some(range => range.executable) || ranges.reduce((total, range) => total + range.size, 0) > 2_097_152) {
            throw new Error('当前 ELF 无法在已知内存区完成固件身份验证。');
        }
        for (const range of ranges) {
            for (let i = 0; i < range.size; i += maxBlock) {
                const length = Math.min(range.size - i, maxBlock);
                const at = flash ? range.address + i : this.policy(core).resolve(core, range.vma + i, length, 'read').address;
                const { widths } = this.capabilities.get(core) ?? await this.probe(core);
                const width = widths[0];
                const aligned = at - at % width;
                const span = Math.ceil((at - aligned + length) / width) * width;
                let actual;
                if (flash) actual = (await this.rawRead(core, aligned, span)).subarray(at - aligned, at - aligned + length);
                else actual = await this.read(core, range.vma + i, length);
                if (!actual.equals(bytes.subarray(range.offset + i, range.offset + i + length))) {
                    throw new Error('板上固件与锁定的 ELF 不一致（' + hex(at) + '）。');
                }
            }
        }
        if (this.transport.closed) throw new Error('实时调试会话已关闭。');
        this.confirmFirmware(core);
    }

    close() { this.confirmed.clear(); this.transport.close(); }
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function pinFirmware(original, parent) {
    const bytes = await fs.readFile(original);
    const digest = hash(bytes);
    await fs.mkdir(parent, { recursive: true });
    const directory = await fs.mkdtemp(path.join(parent, 'elf-'));
    const elf = path.join(directory, path.basename(original));
    try { await fs.writeFile(elf, bytes, { flag: 'wx', mode: 0o600 }); }
    catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error; }
    return { elf, original, digest,
        matchesSource: async () => hash(await fs.readFile(original)) === digest,
        close: () => fs.rm(directory, { recursive: true, force: true }) };
}

module.exports = { createMemoryPolicy, loadSoCMemory, decodeSbcs, SbaTarget, pinFirmware };
