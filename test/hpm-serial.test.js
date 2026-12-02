'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { SerialTerminal, serialBytes, formatRecord } = require('../vendor/serial/terminal');

test('serial sends UTF-8 or whole hex bytes with the requested line ending', () => {
    assert.deepEqual(serialBytes('温度', 'text', 'crlf'), Buffer.from('温度\r\n'));
    assert.deepEqual(serialBytes('01 A0\nFF', 'hex', 'none'), Buffer.from([1, 160, 255]));
    assert.throws(() => serialBytes('a b c', 'hex', 'none'), /完整/);
    assert.throws(() => serialBytes('FF', 'hex', 'unknown'), /换行/);
});

test('terminal records raw bytes and preserves UTF-8 split across reads', async () => {
    const writes = [];
    const time = '2026-12-02T00:01:02.123Z';
    let callbacks;
    const terminal = new SerialTerminal({
        list: async () => [{ path: 'COM21' }],
        open: async (_options, events) => {
            callbacks = events;
            return { write: async value => writes.push(value), close: async () => {} };
        },
        now: () => time,
    });
    await terminal.refresh();
    await assert.rejects(terminal.connect('COM22', '115200'), /端口/);
    await assert.rejects(terminal.connect('COM21', '1e5'), /波特率/);
    assert.equal(await terminal.connect('COM21', '115200'), true);
    const chinese = Buffer.from('温');
    callbacks.onData(chinese.subarray(0, 1));
    callbacks.onData(chinese.subarray(1));
    await terminal.send('FF', 'hex', 'lf');
    assert.deepEqual(writes, [Buffer.from([255, 10])]);
    assert.equal(terminal.stats.rx, 3);
    assert.equal(terminal.stats.tx, 2);
    assert.equal(formatRecord(terminal.records[1], 'text', false), 'RX  温');
    assert.equal(formatRecord(terminal.records[2], 'hex', true), time + '  TX  FF 0A');
    callbacks.onClose();
    assert.equal(terminal.connected, false);
    await assert.rejects(terminal.send('x'), /打开/);
});

test('disposing while a port opens closes the late handle', async () => {
    let finish;
    let closes = 0;
    const terminal = new SerialTerminal({
        list: async () => [{ path: 'mock-port' }],
        open: async () => new Promise(resolve => { finish = resolve; }),
    });
    await terminal.refresh();
    const open = terminal.connect('mock-port', '9600');
    const closing = terminal.close();
    finish({ close: async () => { closes++; } });
    assert.equal(await open, false);
    await closing;
    assert.equal(closes, 1);
    assert.equal(terminal.connected, false);
});
