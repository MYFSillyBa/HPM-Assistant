'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { readTargetMemory, formatValue, readTasks, watchExpression, parseGdbValues } = require('../src/hpm-runtime');

test('OpenOCD reads bounded RV32 memory over local Tcl and handles fragmented replies', async t => {
    const server = net.createServer(socket => {
        socket.on('data', data => {
            assert.equal(data.toString(), 'read_memory 0x2000 8 4\x1a');
            socket.write('0x12 0x');
            setImmediate(() => socket.end('34 86 0x78\x1a'));
        });
    }).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    assert.deepEqual(await readTargetMemory(server.address().port, 0x2000, 4), Buffer.from([0x12, 0x34, 86, 0x78]));
    await assert.rejects(readTargetMemory(server.address().port, 0xffff_ffff, 2), /地址/);
});

test('GDB expressions admit only named variables, member access and array elements', () => {
    assert.equal(watchExpression('sensor.samples[12].value'), 'sensor.samples[12].value');
    for (const expression of ['*(int*)0x4000', 'fun()', 'foo[-1]', 'name\nrun', 'a; monitor halt']) {
        assert.throws(() => watchExpression(expression), /表达式/);
    }
    assert.deepEqual(parseGdbValues('HPM_1\n$1 = 0x2000\nHPM_3\ntype = float\n'), {
        1: '0x2000', 3: 'float',
    });
    assert.equal(parseGdbValues('HPM_0\ntype = struct {\nint x;\n} [2]\n')[0], 'struct {\nint x;\n} [2]');
    assert.equal(formatValue(Buffer.from([0xff, 0xff]), 'short', 'auto'), '-1');
    assert.equal(formatValue(Buffer.from([0xff, 0xff]), 'unsigned short', 'auto'), '65535');
    assert.equal(formatValue(Buffer.from([0, 0, 192, 63]), 'float', 'auto'), '1.5');
    assert.equal(formatValue(Buffer.from([0x12, 0x34]), 'int', 'hex'), '0x3412');
});

test('FreeRTOS uses DWARF offsets, deduplicates tasks and recognizes running tasks', async () => {
    const target = Buffer.alloc(4096);
    const write = (address, value) => target.writeUInt32LE(value, address);
    write(0x120, 2);
    write(0x128, 0x440);
    write(0x200, 2);
    write(0x20c, 0x420);
    write(0x424, 0x460);
    write(0x42c, 0x400);
    write(0x464, 0x208);
    write(0x46c, 0x440);
    for (const [tcb, name, priority] of [[0x400, 'idle', 0], [0x440, 'sensor', 3]]) {
        write(tcb, 0x800);
        write(tcb + 4, priority);
        target.write(name, tcb + 8);
        write(tcb + 24, 0x700);
    }
    const layout = {
        taskCount: 0x120, current: 0x128, currentCount: 1, ready: 0x200, readyCount: 1,
        listSize: 20, sentinel: 8, count: 0, first: 12, next: 4, owner: 12,
        name: 8, nameSize: 16, priority: 4, top: 0, stack: 24,
    };
    const read = (address, count) => Promise.resolve(target.subarray(address, address + count));
    const tasks = await readTasks(read, layout);
    assert.deepEqual(tasks.map(({ name, status, priority }) => [name, status, priority]), [
        ['sensor', '运行中', 3], ['idle', '就绪', 0],
    ]);
    write(0x20c, 0);
    await assert.rejects(readTasks(read, layout), /任务列表/);
});
