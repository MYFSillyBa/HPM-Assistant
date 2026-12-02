'use strict';

const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);
const frameEnd = '\x1a';
const rv32Max = 0xffff_ffff;

function readTargetMemory(port, address, count) {
    if (!Number.isInteger(address) || address < 0 || !Number.isInteger(count) ||
        count < 1 || count > 1024 || address + count - 1 > rv32Max) {
        return Promise.reject(new Error('OpenOCD 读取地址或长度无效。'));
    }
    return new Promise((resolve, reject) => {
        const command = 'read_memory 0x' + address.toString(16) + ' 8 ' + count;
        const socket = net.createConnection({ host: '127.0.0.1', port });
        let response = '';
        const finish = (error, value) => {
            socket.destroy();
            if (error) reject(error);
            else resolve(value);
        };
        socket.setTimeout(2000, () => finish(new Error('读取 OpenOCD 目标内存超时。')));
        socket.setEncoding('utf8');
        socket.once('connect', () => socket.write(command + frameEnd));
        socket.on('data', chunk => {
            response += chunk;
            const end = response.indexOf(frameEnd);
            if (end < 0) {
                if (response.length > 65_536) finish(new Error('OpenOCD 内存响应超出长度限制。'));
                return;
            }
            const body = response.slice(0, end).trim();
            const values = body.split(/\s+/);
            if (values.length !== count || values.some(value =>
                !/^(?:0x[\da-f]{1,8}|\d{1,3})$/i.test(value) || Number(value) > 255)) {
                finish(new Error('OpenOCD 无法读取目标内存。' + (body ? '\n' + body.slice(0, 240) : '')));
                return;
            }
            finish(undefined, Buffer.from(values.map(Number)));
        });
        socket.once('error', finish);
        socket.once('end', () => finish(new Error('OpenOCD 在返回数据前已断开。')));
    });
}

async function freeLoopbackPort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    return port;
}

function watchExpression(value) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text.length > 120 || !/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*|\[\d{1,8}\])*$/.test(text)) {
        throw new Error('变量表达式只支持变量名、结构体成员和固定下标。');
    }
    return text;
}

function parseGdbValues(output) {
    const values = {};
    let key;
    let type;
    for (const line of output.split(/\r?\n/)) {
        const marker = /^HPM_(\d+)$/.exec(line);
        if (marker) {
            key = marker[1];
            type = false;
        } else if (key !== undefined) {
            const value = /^(\$\d+|type)\s*=\s*(.+)$/.exec(line);
            if (value) {
                type = value[1] === 'type';
                values[key] = value[2].trim();
            } else if (type && line.trim()) {
                values[key] += '\n' + line.trim();
            }
        }
    }
    return values;
}

async function gdbValues(environment, elf, commands) {
    if (!environment.gdb) throw new Error('请选择 SDK 自带的 RISC-V GDB。');
    const args = ['--nx', '--nh', '--batch', '-iex', 'set auto-load off', elf,
        ...commands.flatMap((command, index) => ['-ex', 'echo HPM_' + index + '\\n', '-ex', command])];
    try {
        const { stdout } = await run(environment.gdb, args, { env: environment.env, windowsHide: true, timeout: 8000 });
        return parseGdbValues(stdout);
    } catch (error) {
        if (error.killed || typeof error.code !== 'number') throw new Error('读取 ELF 调试符号失败。' + error.message);
        return parseGdbValues(error.stdout ?? '');
    }
}

function formatValue(buffer, type, format) {
    const width = buffer.length;
    const cleanType = type.replace(/\b(?:const|volatile|restrict)\b/g, '').replace(/\s+/g, ' ').trim();
    if (format === 'bytes') return buffer.toString('hex').match(/../g).join(' ');
    if (format === 'hex') return '0x' + Buffer.from(buffer).reverse().toString('hex');
    if (cleanType === 'float' && width === 4) return String(buffer.readFloatLE());
    if (cleanType === 'double' && width === 8) return String(buffer.readDoubleLE());
    if (/^(?:_Bool|bool)$/.test(cleanType) && width === 1) return buffer[0] ? 'true' : 'false';
    if (cleanType.includes('*') || /(?:^| )enum\b|^(struct|union)\b|\[/.test(cleanType) || ![1, 2, 4, 8].includes(width)) {
        return '0x' + Buffer.from(buffer).reverse().toString('hex');
    }
    const signed = !/\bunsigned\b|^(?:uint|size_t|uintptr_t)/.test(cleanType);
    if (width === 8) return String(signed ? buffer.readBigInt64LE() : buffer.readBigUInt64LE());
    return String(signed ? buffer.readIntLE(0, width) : buffer.readUIntLE(0, width));
}

async function resolveWatch(environment, elf, input) {
    const expressions = input.map(watchExpression);
    const commands = [];
    const watches = expressions.map(expression => {
        const index = commands.length;
        commands.push('p/x (unsigned long)&(' + expression + ')', 'p sizeof(' + expression + ')',
            'whatis ' + expression, 'ptype ' + expression);
        const indices = [...expression.matchAll(/\[(\d+)\]/g)];
        if (indices.length > 6) throw new Error('单个变量最多支持 6 级数组下标。');
        for (const match of indices) commands.push('ptype ' + expression.slice(0, match.index));
        return { expression, index, indices };
    });
    const values = await gdbValues(environment, elf, commands);
    return watches.map(({ expression, index, indices }) => {
        const address = Number(values[index]);
        const size = Number(values[index + 1]);
        const type = values[index + 2];
        const expanded = values[index + 3];
        if (!Number.isInteger(address) || address < 1 || !Number.isInteger(size) || !type) {
            return { expression, error: '找不到可读取的变量地址。请使用带调试信息的 ELF 和静态分配的变量。' };
        }
        if (/\(/.test(type) && !/\(\s*\*\s*(?:(?:const|volatile)\s*)*\)\s*\([^)]*\)$/.test(type)) {
            return { expression, error: '请选择变量或结构体成员。该符号是函数。' };
        }
        for (const [position, match] of indices.entries()) {
            const arrayType = values[index + 4 + position] ?? '';
            const bound = /\[(\d+)\](?:\s*\[\d+\])*\s*$/.exec(arrayType);
            if (!bound || /\(\s*\*/.test(arrayType.split('\n').at(-1)) || Number(match[1]) >= Number(bound[1])) {
                return { expression, error: '下标越界，或下标用于无法静态验证长度的指针。' };
            }
        }
        if (size < 1 || size > 64) return { expression, error: '变量超过 64 字节，请选择结构体成员或数组元素。' };
        const valueType = type.includes('*') || !expanded || expanded.includes('\n') ? type : expanded;
        return { expression, address, size, type, valueType };
    });
}

const taskQueries = {
    taskCount: '&uxCurrentNumberOfTasks',
    currentSingle: '&pxCurrentTCB',
    currentMultiple: '&pxCurrentTCBs',
    currentCount: 'sizeof(pxCurrentTCBs) / sizeof(pxCurrentTCBs[0])',
    ready: '&pxReadyTasksLists',
    readyCount: 'sizeof(pxReadyTasksLists) / sizeof(pxReadyTasksLists[0])',
    delayedOne: '&xDelayedTaskList1',
    delayedTwo: '&xDelayedTaskList2',
    pending: '&xPendingReadyList',
    suspended: '&xSuspendedTaskList',
    deleted: '&xTasksWaitingTermination',
    listSize: 'sizeof(List_t)',
    sentinel: '&((List_t *)0)->xListEnd',
    count: '&((List_t *)0)->uxNumberOfItems',
    first: '&((List_t *)0)->xListEnd.pxNext',
    next: '&((ListItem_t *)0)->pxNext',
    owner: '&((ListItem_t *)0)->pvOwner',
    name: '&((TCB_t *)0)->pcTaskName',
    nameSize: 'sizeof(((TCB_t *)0)->pcTaskName)',
    priority: '&((TCB_t *)0)->uxPriority',
    top: '&((TCB_t *)0)->pxTopOfStack',
    stack: '&((TCB_t *)0)->pxStack',
    end: '&((TCB_t *)0)->pxEndOfStack',
};

async function resolveTasks(environment, elf) {
    const entries = Object.entries(taskQueries);
    const values = await gdbValues(environment, elf, entries.map(([, value]) => 'p/x (unsigned long)(' + value + ')'));
    const layout = Object.fromEntries(entries.map(([name], i) => [name, Number(values[i])]));
    layout.current = layout.currentMultiple || layout.currentSingle;
    layout.currentCount = layout.currentMultiple ? layout.currentCount : 1;
    return layout;
}

async function readTasks(read, layout, readMany) {
    const required = ['taskCount', 'current', 'currentCount', 'ready', 'readyCount', 'listSize',
        'sentinel', 'count', 'first', 'next', 'owner', 'name', 'nameSize', 'priority', 'top', 'stack'];
    if (required.some(key => !Number.isInteger(layout[key]) || layout[key] < 0) ||
        !layout.taskCount || !layout.current || !layout.ready || layout.readyCount < 1 || layout.readyCount > 128 ||
        layout.currentCount < 1 || layout.currentCount > 8 || layout.listSize < 12 || layout.listSize > 256 ||
        layout.nameSize < 1 || layout.nameSize > 128 ||
        Math.max(layout.count, layout.first, layout.next, layout.owner, layout.priority, layout.top, layout.stack,
            layout.name + layout.nameSize, layout.end || 0) > 512) {
        throw new Error('ELF 缺少 FreeRTOS 内核调试符号，或任务列表布局与当前 RV32 目标不符。');
    }
    async function blocks(ranges) {
        if (!readMany) return Promise.all(ranges.map(({ address, length }) => read(address, length)));
        const data = await readMany(ranges);
        return ranges.map((range, index) => {
            const item = data[index];
            if (item?.bytes?.length !== range.length) throw new Error(item?.error ?? 'FreeRTOS 内存快照不完整。');
            return item.bytes;
        });
    }
    const anchors = [{ address: layout.taskCount, length: 4 }, { address: layout.current, length: layout.currentCount * 4 }];
    const [countBytes, current] = (await blocks(anchors)).map(bytes => Buffer.from(bytes));
    const taskCount = countBytes.readUInt32LE();
    if (taskCount > 128) throw new Error('FreeRTOS 任务计数超出单次读取上限（128）。');
    if (!taskCount) return [];
    const tasks = new Map();
    for (let core = 0; core < layout.currentCount; core++) {
        const address = current.readUInt32LE(core * 4);
        if (address) tasks.set(address, { status: '运行中', core });
    }
    const lists = [
        ...Array.from({ length: layout.readyCount }, (_, i) => [layout.ready + i * layout.listSize, '就绪']),
        [layout.pending, '等待就绪'], [layout.delayedOne, '阻塞'], [layout.delayedTwo, '阻塞'],
        [layout.suspended, '挂起或无限期阻塞'], [layout.deleted, '等待删除'],
    ].filter(([address]) => address);
    const headers = lists.map(([address]) => ({ address, length: Math.max(layout.count, layout.first) + 4 }));
    const headerBytes = (await blocks(headers)).map(bytes => Buffer.from(bytes));
    const snapshotError = () => new Error('FreeRTOS 任务列表在读取期间变化或未初始化，请暂停已启动的目标后刷新。');
    for (const [index, [address, status]] of lists.entries()) {
        const header = headerBytes[index];
        const count = header.readUInt32LE(layout.count);
        if (count > taskCount) throw snapshotError();
        const sentinel = address + layout.sentinel;
        let item = header.readUInt32LE(layout.first);
        const seen = new Set();
        for (let i = 0; i < count; i++) {
            if (!item || item === sentinel || seen.has(item)) throw snapshotError();
            seen.add(item);
            const data = await read(item, Math.max(layout.next, layout.owner) + 4);
            const owner = data.readUInt32LE(layout.owner);
            if (!owner) throw snapshotError();
            if (!tasks.has(owner)) tasks.set(owner, { status });
            item = data.readUInt32LE(layout.next);
        }
        if (count && item !== sentinel) throw snapshotError();
    }
    if (tasks.size !== taskCount) throw snapshotError();
    const length = Math.max(layout.priority + 4, layout.top + 4, layout.stack + 4,
        layout.name + layout.nameSize, Number.isInteger(layout.end) ? layout.end + 4 : 0);
    const result = [];
    const taskInfo = [...tasks];
    const taskBytes = await blocks(taskInfo.map(([address]) => ({ address, length })));
    for (const [index, [address, state]] of taskInfo.entries()) {
        const data = taskBytes[index];
        const name = data.subarray(layout.name, layout.name + layout.nameSize).toString('utf8').split('\0')[0];
        result.push({
            address, name, ...state,
            priority: data.readUInt32LE(layout.priority),
            stack: data.readUInt32LE(layout.stack), top: data.readUInt32LE(layout.top),
            end: Number.isInteger(layout.end) ? data.readUInt32LE(layout.end) : undefined,
        });
    }
    if (readMany) {
        const again = await blocks([...anchors, ...headers]);
        const before = [countBytes, current, ...headerBytes];
        if (again.some((bytes, i) => !bytes.equals(before[i]))) throw snapshotError();
    }
    return result;
}

module.exports = { freeLoopbackPort, readTargetMemory, watchExpression, parseGdbValues, formatValue, resolveWatch, resolveTasks, readTasks };
