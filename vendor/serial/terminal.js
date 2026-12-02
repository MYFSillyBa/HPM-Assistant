'use strict';

const { StringDecoder } = require('node:string_decoder');
const { listPorts, openTransport } = require('../signal-dock/src/transport.cjs');

const eols = new Map([['none', ''], ['lf', '\n'], ['cr', '\r'], ['crlf', '\r\n']]);
const payloadLimit = 65536;
const logLimit = 512 * 1024;
const recordLimit = 2000;

function serialBytes(text, mode = 'text', newline = 'none') {
    if (typeof text !== 'string' || text.length > payloadLimit * 2) throw new Error('串口发送内容不能超过 64 KiB。');
    if (!eols.has(newline)) throw new Error('请选择有效的换行方式。');
    let bytes;
    if (mode === 'hex') {
        const hex = text.replace(/\s/g, '');
        if (hex.length % 2 || /[^0-9a-f]/i.test(hex)) throw new Error('请输入完整的 HEX 字节，例如 01 A0 FF。');
        bytes = Buffer.from(hex, 'hex');
    } else if (mode === 'text') {
        bytes = Buffer.from(text, 'utf8');
    } else {
        throw new Error('请选择文本或 HEX 发送格式。');
    }
    const payload = Buffer.concat([bytes, Buffer.from(eols.get(newline))]);
    if (payload.length > payloadLimit) throw new Error('串口发送内容不能超过 64 KiB。');
    if (!payload.length) throw new Error('请输入要发送的内容。');
    return payload;
}

function printable(text) {
    return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
        value => '\\x' + value.charCodeAt(0).toString(16).padStart(2, '0'));
}

function formatRecord(record, mode, timestamps) {
    const content = mode === 'hex' ? record.hex : record.text;
    if (!content) return '';
    return (timestamps ? record.time + '  ' : '') + record.direction + '  ' + content;
}

class SerialTerminal {
    constructor({ list = listPorts, open = openTransport, onRecord = () => {}, onChange = () => {},
        onError = () => {}, now = () => new Date().toISOString() } = {}) {
        this.list = list;
        this.open = open;
        this.onRecord = onRecord;
        this.onChange = onChange;
        this.onError = onError;
        this.now = now;
        this.ports = [];
        this.stats = { rx: 0, tx: 0 };
        this.records = [];
        this.logSize = 0;
        this.sequence = 0;
    }

    get connected() { return Boolean(this.current?.transport); }

    async refresh() {
        this.ports = (await this.list()).filter(port => typeof port.path === 'string')
            .map(({ path, friendlyName, manufacturer }) => ({
                path, description: friendlyName || manufacturer || '',
            })).sort((left, right) => left.path.localeCompare(right.path, undefined, { numeric: true }));
        this.onChange();
    }

    append(direction, bytes, text) {
        if (!bytes.length && !text) return;
        const hex = bytes.toString('hex').toUpperCase().match(/../g)?.join(' ') ?? '';
        const record = { id: ++this.sequence, time: this.now(), direction, text: printable(text), hex };
        this.logSize += record.text.length + record.hex.length;
        this.records.push(record);
        while (this.records.length > recordLimit || (this.logSize > logLimit && this.records.length > 1)) {
            const oldest = this.records.shift();
            this.logSize -= oldest.text.length + oldest.hex.length;
        }
        this.onRecord();
    }

    async connect(port, baud) {
        if (this.current || this.closing) throw new Error('请先等待当前串口操作完成。');
        if (!this.ports.some(item => item.path === port)) throw new Error('请选择刷新后列出的串口端口。');
        if (!/^[0-9]+$/.test(String(baud)) || !Number.isSafeInteger(Number(baud)) ||
            Number(baud) < 1 || Number(baud) > 12000000) {
            throw new Error('波特率必须是 1 到 12000000 之间的整数。');
        }
        const current = { decoder: new StringDecoder('utf8') };
        this.current = current;
        current.ready = this.connectTransport(current, port, Number(baud));
        return current.ready;
    }

    async connectTransport(current, port, baudRate) {
        try {
            const transport = await this.open({ kind: 'serial', path: port, baudRate, dtr: false, rts: false }, {
                onData: bytes => {
                    if (this.current !== current) return;
                    this.stats.rx += bytes.length;
                    this.append('RX', bytes, current.decoder.write(bytes));
                },
                onError: error => {
                    if (this.current === current) this.onError(error);
                },
                onClose: () => {
                    if (this.current !== current) return;
                    this.current = undefined;
                    this.flush(current);
                    this.onChange();
                },
            });
            if (this.current !== current) {
                await transport.close();
                return false;
            }
            current.transport = transport;
            this.onChange();
            return true;
        } catch (error) {
            if (this.current === current) {
                this.current = undefined;
                this.flush(current);
                this.onChange();
            }
            throw error;
        }
    }

    async send(text, mode, newline) {
        const current = this.current;
        if (!current?.transport) throw new Error('请先打开串口。');
        const bytes = serialBytes(text, mode, newline);
        await current.transport.write(bytes);
        this.stats.tx += bytes.length;
        this.append('TX', bytes, bytes.toString('utf8'));
    }

    flush(current) {
        this.append('RX', Buffer.alloc(0), current.decoder.end());
    }

    close() {
        if (this.closing) return this.closing;
        const current = this.current;
        if (!current) return Promise.resolve();
        this.current = undefined;
        this.closing = (async () => {
            try {
                await current.ready;
                await current.transport?.close();
            } finally {
                this.flush(current);
                this.closing = undefined;
                this.onChange();
            }
        })();
        return this.closing;
    }

    clear() {
        this.records = [];
        this.logSize = 0;
        this.stats = { rx: 0, tx: 0 };
    }

    transcript(mode, timestamps, after = 0) {
        return this.records.filter(record => record.id > after)
            .map(record => formatRecord(record, mode, timestamps)).filter(Boolean).join('\n');
    }
}

module.exports = { SerialTerminal, serialBytes, formatRecord };
