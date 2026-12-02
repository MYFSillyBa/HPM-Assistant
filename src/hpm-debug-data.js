'use strict';

const { SaxesParser } = require('saxes');

function number(value) {
    if (typeof value !== 'string' || !/^(?:0x[\da-f]+|\d+)$/i.test(value)) return NaN;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed < 0x1_0000_0000 ? parsed : NaN;
}

function parseMemoryAddress(input) {
    const address = number(typeof input === 'string' ? input.trim() : '');
    if (!Number.isInteger(address)) throw new Error('请输入有效的 RV32 地址（十六进制请用 0x 开头）。');
    return address;
}

function parseMemoryBytes(input) {
    const compact = typeof input === 'string' && input.trim();
    if (!compact || compact.length > 4096) throw new Error('请输入 1 至 256 个十六进制字节。');
    const bytes = compact.split(/\s+/);
    if (bytes.length > 256 || bytes.some(value => !/^[\da-f]{2}$/i.test(value))) {
        throw new Error('使用空格或换行分隔，每个字节填写两位十六进制。');
    }
    return Buffer.from(bytes.join(''), 'hex');
}

function formatMemory(address, buffer) {
    const rows = [];
    for (let offset = 0; offset < buffer.length; offset += 16) {
        const data = [...buffer.subarray(offset, offset + 16)];
        rows.push({ address: address + offset,
            hex: data.map(byte => byte.toString(16).padStart(2, '0')).join(' '),
            ascii: data.map(byte => byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.').join('') });
    }
    return rows;
}

function xmlTree(text) {
    if (typeof text !== 'string' || text.length > 8 * 1024 * 1024) throw new Error('SVD 超出 8 MiB 限制。');
    const root = { children: [] };
    const stack = [root];
    const parser = new SaxesParser();
    let nodes = 0;
    parser.on('doctype', () => { throw new Error('SVD 不支持 DOCTYPE 或外部实体。'); });
    parser.on('opentag', ({ name, attributes }) => {
        if (stack.length > 48 || ++nodes > 300_000) throw new Error('SVD 结构超出处理上限。');
        const node = { tag: name.split(':').at(-1), attributes, children: [], text: '' };
        stack.at(-1).children.push(node);
        stack.push(node);
    });
    parser.on('text', text => { if (stack.length > 1) stack.at(-1).text += text; });
    parser.on('cdata', text => { if (stack.length > 1) stack.at(-1).text += text; });
    parser.on('closetag', () => stack.pop());
    parser.write(text).close();
    return root.children[0];
}

const children = (node, tag) => node?.children.filter(child => child.tag === tag) ?? [];
const child = (node, tag) => children(node, tag)[0];
const value = (node, tag) => child(node, tag)?.text.trim();

function overlay(own, base) {
    if (!base) return own;
    const replaced = new Set(own.children.map(child => child.tag));
    return { ...own, children: [...base.children.filter(child => !replaced.has(child.tag)), ...own.children] };
}

function expand(node, callback) {
    const template = value(node, 'name');
    if (!template) return;
    const dimension = value(node, 'dim');
    if (dimension === undefined) { callback(template, 0); return; }
    const count = number(dimension);
    const increment = number(value(node, 'dimIncrement'));
    if (!count || count > 256 || !Number.isInteger(increment)) throw new Error('SVD 的数组长度或地址增量无效。');
    const string = value(node, 'dimIndex');
    let labels = string?.split(',').map(label => label.trim());
    if (labels?.length === 1) {
        const range = /^(\d+|[A-Z])-(\d+|[A-Z])$/i.exec(string);
        if (range) {
            const digits = /^\d+$/.test(range[1]) && /^\d+$/.test(range[2]);
            const from = digits ? Number(range[1]) : range[1].charCodeAt(0);
            const to = digits ? Number(range[2]) : range[2].charCodeAt(0);
            if (to - from + 1 !== count) throw new Error('SVD 的 dimIndex 与 dim 不一致。');
            labels = Array.from({ length: count }, (_, i) => digits ? String(from + i) : String.fromCharCode(from + i));
        }
    }
    if (labels && labels.length !== count) throw new Error('SVD 的 dimIndex 与 dim 不一致。');
    for (let i = 0; i < count; i++) {
        const label = labels?.[i] ?? String(i);
        callback(template.includes('%s') ? template.replaceAll('%s', label) : template + '[' + label + ']', i * increment);
    }
}

function parseFields(register, bitSize) {
    const fields = children(child(register, 'fields'), 'field');
    const byName = new Map(fields.map(field => [value(field, 'name'), field]));
    const result = [];
    for (const original of fields) {
        const field = overlay(original, byName.get(original.attributes.derivedFrom));
        const range = /^\[(\d+):(\d+)\]$/.exec(value(field, 'bitRange') || '');
        const lsb = Number(range?.[2] ?? value(field, 'bitOffset') ?? value(field, 'lsb'));
        const width = Number(value(field, 'bitWidth')) || Number(range?.[1] ?? value(field, 'msb')) - lsb + 1;
        if (!Number.isInteger(lsb) || !Number.isInteger(width) || lsb < 0 || width < 1 || lsb + width > bitSize) continue;
        const definitions = new Map(children(child(field, 'enumeratedValues'), 'enumeratedValue')
            .map(item => [number(value(item, 'value')), value(item, 'name')]).filter(entry => Number.isInteger(entry[0])));
        expand(field, (name, offset) => {
            if (lsb + offset + width > bitSize) return;
            result.push({ name, lsb: lsb + offset, width, readAction: value(field, 'readAction'), definitions: Object.fromEntries(definitions) });
        });
    }
    return result;
}

function parseSvd(text) {
    const device = xmlTree(text);
    const name = value(device, 'name');
    if (device?.tag !== 'device' || !name) throw new Error('SVD 缺少有效的 device/name。');
    const peripherals = children(child(device, 'peripherals'), 'peripheral');
    const names = new Map();
    for (const peripheral of peripherals) names.set(value(peripheral, 'name'), peripheral);
    const namedNodes = new Map(names);
    function index(node, prefix) {
        for (const nested of (child(node, 'registers') ?? node).children) {
            if (nested.tag !== 'register' && nested.tag !== 'cluster') continue;
            const key = prefix + '.' + value(nested, 'name');
            namedNodes.set(key, nested);
            if (nested.tag === 'cluster') index(nested, key);
        }
    }
    for (const [key, peripheral] of names) index(peripheral, key);

    function resolve(node, locals, seen = new Set()) {
        const key = node.attributes.derivedFrom;
        if (!key) return node;
        const base = locals.get(key) ?? namedNodes.get(key);
        if (!base || seen.has(base) || seen.size >= 20) throw new Error('SVD 无法解析 derivedFrom ' + key + '。');
        const stack = new Set(seen);
        stack.add(node);
        return overlay(node, resolve(base, locals, stack));
    }

    const groups = [];
    let total = 0;
    function walk(container, start, prefix, defaults, registers, depth = 0) {
        if (depth > 12) throw new Error('SVD 寄存器组嵌套过深。');
        const raw = (child(container, 'registers') ?? container).children.filter(item => item.tag === 'register' || item.tag === 'cluster');
        const locals = new Map(raw.map(item => [value(item, 'name'), item]));
        for (const original of raw) {
            const item = resolve(original, locals);
            const offset = number(value(item, 'addressOffset'));
            if (!Number.isInteger(offset)) continue;
            const size = number(value(item, 'size')) || defaults.size;
            const access = value(item, 'access') || defaults.access;
            expand(item, (label, delta) => {
                const address = start + offset + delta;
                if (address >= 0x1_0000_0000) return;
                if (item.tag === 'cluster') { walk(item, address, prefix + label + '.', { size, access }, registers, depth + 1); return; }
                if (![8, 16, 32].includes(size) || address % (size / 8)) return;
                if (++total > 32_768) throw new Error('SVD 寄存器数量超出处理上限。');
                const fields = parseFields(item, size);
                registers.push({
                    name: prefix + label, address, width: size / 8, access,
                    sideEffect: value(item, 'readAction') || fields.find(field => field.readAction)?.readAction,
                    fields,
                });
            });
        }
    }
    for (const original of peripherals) {
        const peripheral = resolve(original, names);
        const base = number(value(peripheral, 'baseAddress'));
        if (!Number.isInteger(base)) continue;
        const defaults = {
            size: number(value(peripheral, 'size')) || number(value(device, 'size')) || 32,
            access: value(peripheral, 'access') || value(device, 'access') || 'read-write',
        };
        expand(peripheral, (label, delta) => {
            if (groups.length >= 1024) throw new Error('SVD 外设数量超出处理上限。');
            const registers = [];
            walk(peripheral, base + delta, '', defaults, registers);
            if (registers.length) groups.push({ name: label, registers });
        });
    }
    return { name, groups };
}

async function readRegister(access, register, confirmSideEffects = false) {
    if (/^write/i.test(register.access)) throw new Error('该寄存器仅允许写入。');
    if (register.sideEffect && !confirmSideEffects) throw new Error('读取此寄存器有副作用，需要明确确认。');
    const bytes = await access.read(register.address, register.width, { kind: 'register', width: register.width });
    const raw = bytes.readUIntLE(0, register.width);
    return { raw, fields: register.fields.map(field => {
        const value = Math.floor(raw / 2 ** field.lsb) % 2 ** field.width;
        return { name: field.name, value, label: field.definitions[value], width: field.width, lsb: field.lsb };
    }) };
}

module.exports = { parseSvd, readRegister, parseMemoryAddress, parseMemoryBytes, formatMemory };
