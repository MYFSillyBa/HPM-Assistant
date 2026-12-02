'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { LiveGraphTracks } = require('../vendor/signal-dock/src/live-graph.cjs');

test('optional Live Graph maintains stable named channels and records actual sample times', () => {
    const tracks = new LiveGraphTracks();
    assert.equal(tracks.add({ time: 20, values: [] }), undefined);
    assert.deepEqual(tracks.add({ time: 20, values: [['motor.speed', 5]] }), {
        names: ['motor.speed'], values: [5], elapsedMs: 0, latencyMs: 0,
    });
    assert.deepEqual(tracks.add({ time: 27.5, latencyMs: 1, values: [['motor.temp', 14]] }), {
        names: ['motor.speed', 'motor.temp'], values: [undefined, 14], elapsedMs: 7.5, latencyMs: 1,
    });
});

const { createDecoder, encodeSample } = require('../vendor/signal-dock/src/protocol.cjs');
const { openTransport } = require('../vendor/signal-dock/src/transport.cjs');

function deferred() {
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    return { promise, resolve };
}

test('signal decoding covers JustFloat, FireWater and unmodified RawData', () => {
    for (const mode of ['justfloat', 'firewater']) {
        const message = encodeSample(mode, [1.5, -2, 0.25]);
        const decoder = createDecoder(mode);
        assert.deepEqual(decoder.push(message.subarray(0, 2)), []);
        assert.deepEqual(decoder.push(message.subarray(2)).map(frame => frame.values), [[1.5, -2, 0.25]]);
    }
    const bytes = Buffer.from([0, 0xff, 0x7f, 10]);
    assert.deepEqual(createDecoder('rawdata').push(bytes), [{ kind: 'raw', bytes }]);
});

test('waveform demo emits four decoded channels without opening serial ports', { timeout: 2000 }, async t => {
    const samples = deferred();
    const decoder = createDecoder('justfloat');
    const demo = await openTransport({ kind: 'demo', demoChannels: 4, demoMs: 1 }, {
        onData(bytes) { samples.resolve(decoder.push(bytes)); },
    });
    t.after(() => demo.close());
    const [frame] = await samples.promise;
    assert.equal(frame.kind, 'sample');
    assert.equal(frame.values.length, 4);
    assert.ok(frame.values.every(Number.isFinite));
});

test('TCP and UDP waveform transports deliver data over loopback', { timeout: 4000 }, async t => {
    const tcpData = deferred();
    const udpData = deferred();
    const tcpServer = await openTransport({ kind: 'tcpServer', host: '127.0.0.1', port: 0 },
        { onData: tcpData.resolve });
    t.after(() => tcpServer.close());
    const tcpClient = await openTransport({ kind: 'tcpClient', host: '127.0.0.1', port: tcpServer.address().port });
    t.after(() => tcpClient.close());
    const udpReceiver = await openTransport({ kind: 'udp', localHost: '127.0.0.1', localPort: 0 },
        { onData: udpData.resolve });
    t.after(() => udpReceiver.close());
    const udpSender = await openTransport({ kind: 'udp', localHost: '127.0.0.1', localPort: 0,
        remoteHost: '127.0.0.1', remotePort: udpReceiver.address().port });
    t.after(() => udpSender.close());

    await Promise.all([tcpClient.write(Buffer.from('TCP')), udpSender.write(Buffer.from('UDP'))]);
    const received = await Promise.all([tcpData.promise, udpData.promise]);
    assert.deepEqual(received.map(bytes => bytes.toString()), ['TCP', 'UDP']);
});
