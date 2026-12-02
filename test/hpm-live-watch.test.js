'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { existsSync } = require('node:fs');
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { promisify } = require('node:util');
const vm = require('node:vm');
const esbuild = require('esbuild');

const exec = promisify(execFile);
const liveWatchRoot = path.resolve(__dirname, '..', 'vendor', 'live-watch', 'src');

function compileModule(entry, mocks = {}) {
    const result = esbuild.buildSync({
        entryPoints: [path.join(liveWatchRoot, entry)],
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'node',
        target: 'node20',
        external: ['vscode'],
    });
    const mod = { exports: {} };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', result.outputFiles[0].text);
    fn(name => {
        if (Object.hasOwn(mocks, name)) return mocks[name];
        return require(name);
    }, mod, mod.exports, path.join(liveWatchRoot, entry), path.dirname(path.join(liveWatchRoot, entry)));
    return mod.exports;
}

function mockVscode(configValues = {}) {
    const configListeners = [];
    const state = new Map();
    const vscode = {
        workspace: {
            isTrusted: true,
            workspaceFolders: [],
            getConfiguration: () => ({
                get: (key, fallback) => Object.hasOwn(configValues, key) ? configValues[key] : fallback,
            }),
            onDidChangeConfiguration: listener => {
                configListeners.push(listener);
                return { dispose() {} };
            },
        },
        env: { remoteName: undefined },
    };
    const context = {
        workspaceState: {
            get: (key, fallback) => state.has(key) ? state.get(key) : fallback,
            update: (key, value) => { state.set(key, value); return Promise.resolve(); },
        },
    };
    return { vscode, context, state, configListeners };
}

test('watchNode formats RV32 scalars, enums, pointers and validates write inputs', () => {
    const {
        DisplayFormat, createWatchNode, flattenTree, formatValue, parseWriteValue,
    } = compileModule('model/watchNode.ts');

    const floatNode = createWatchNode('kp', 'kp', 'float', 0x01080000, 4, true);
    floatNode.displayFormat = DisplayFormat.Auto;
    assert.equal(formatValue(floatNode, 0x3fc00000), '1.50000');

    const enumNode = createWatchNode('mode', 'mode', 'enum Mode', 0x01080004, 4, false);
    enumNode.enumValueNames = { '0': 'MODE_IDLE', '2': 'MODE_RUN' };
    assert.equal(formatValue(enumNode, 2), 'MODE_RUN (2)');

    const ptrNode = createWatchNode('ptr', 'ptr', 'struct Node *', 0x01080008, 4, true);
    assert.equal(formatValue(ptrNode, 0x01080100), '0x01080100');
    ptrNode.displayFormat = DisplayFormat.Binary;
    assert.equal(formatValue(ptrNode, 0x0000000a), '0b00000000000000000000000000001010');

    const root = createWatchNode('ctrl', 'ctrl', 'struct Ctrl', 0x01080000, 8, true);
    root.children.push(floatNode, enumNode);
    assert.equal(formatValue(root, 0), '');
    assert.deepEqual(flattenTree([root]).map(r => [r.name, r.depth]), [['ctrl', 0], ['kp', 1], ['mode', 1]]);

    assert.equal(parseWriteValue('1.5', 'float'), 0x3fc00000);
    assert.equal(parseWriteValue('true', 'bool', 1), 1);
    assert.equal(parseWriteValue('0x1a', 'uint16_t', 2), 26);
    assert.equal(parseWriteValue('70000', 'uint16_t', 2), null);
    assert.equal(parseWriteValue('not-a-number', 'int32_t', 4), null);
});

test('endpoint detects OpenOCD Tcl ports and verifies HPM OpenOCD 0.12.0 capture mode', async t => {
    const { portFromArgs, localOpenOcdPorts, isTclServer } = compileModule('endpoint.ts');
    const { OpenOcdTclClient } = compileModule('transport/openOcdTclClient.ts');

    assert.equal(portFromArgs(['-c', 'tcl port disabled', '-c', 'if {[catch {tcl port 45678}]} {tcl_port 45678}']), 45678);
    assert.deepEqual(
        localOpenOcdPorts(
            '"openocd.exe","4321","Console","1","12,340 K"\r\n',
            '  TCP    127.0.0.1:6666         0.0.0.0:0              LISTENING       4321\r\n' +
            '  TCP    127.0.0.1:3333         0.0.0.0:0              LISTENING       9999\r\n',
        ),
        [{ host: '127.0.0.1', port: 6666 }],
    );

    const memory = new Map([[0x01080000, 0x3fc00000], [0x01080004, 0x0000002a]]);
    const server = net.createServer(socket => {
        let buf = '';
        socket.on('data', chunk => {
            buf += chunk.toString('utf8');
            let idx;
            while ((idx = buf.indexOf('\x1a')) !== -1) {
                const cmd = buf.slice(0, idx);
                buf = buf.slice(idx + 1);
                if (cmd === 'capture {version}') {
                    socket.write('Open On-Chip Debugger 0.12.0+dev-00003-g02cebd827\x1a');
                } else if (cmd.startsWith('ocd_')) {
                    socket.write(`invalid command name "${cmd.split(' ')[0]}"\x1a`);
                } else {
                    const match = /capture \{echo (__livewatch_\d+__); ([^}]+)\}/.exec(cmd);
                    assert.ok(match, 'Unexpected command: ' + cmd);
                    const [, marker, inner] = match;
                    const mdw = /^mdw (0x[0-9a-f]+) (\d+)$/i.exec(inner);
                    const mww = /^mww (0x[0-9a-f]+) (0x[0-9a-f]+)$/i.exec(inner);
                    if (mdw) {
                        const base = parseInt(mdw[1], 16) >>> 0;
                        const count = Number(mdw[2]);
                        const vals = Array.from({ length: count }, (_, i) =>
                            (memory.get((base + i * 4) >>> 0) ?? 0).toString(16).padStart(8, '0')).join(' ');
                        // Split across TCP writes to verify framing resilience.
                        socket.write(`${marker}\n0x${base.toString(16)}: `);
                        setImmediate(() => socket.write(`${vals}\n\x1a`));
                    } else if (mww) {
                        memory.set(parseInt(mww[1], 16) >>> 0, parseInt(mww[2], 16) >>> 0);
                        socket.write(`${marker}\n\x1a`);
                    } else {
                        socket.write(`${marker}\n\x1a`);
                    }
                }
            }
        });
    }).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const port = server.address().port;

    assert.equal(await isTclServer({ host: '127.0.0.1', port }), true);
    const client = new OpenOcdTclClient('127.0.0.1', port);
    await client.connect();
    t.after(() => client.disconnect());
    assert.deepEqual(await client.readMemory32(0x01080000, 2), [0x3fc00000, 42]);
    await client.writeMemory32(0x01080004, 99);
    assert.deepEqual(await client.readMemory32(0x01080004, 1), [99]);
});

test('LiveWatchService enforces HPM RAM windows, merges ELF sections and supports polling/writeback', async t => {
    const { vscode, context } = mockVscode();
    const { LiveWatchService, HPM_DEFAULT_RAM_REGIONS } = compileModule('service/liveWatchService.ts', { vscode });

    // Confirm HPM defaults cover DLM/AXI_SRAM/SDRAM/AHB_SRAM/APB_SRAM and reject STM32 0x20000000.
    assert.ok(HPM_DEFAULT_RAM_REGIONS.some(r => 0x01080000 >= r.start && 0x01080004 <= r.end));
    assert.ok(HPM_DEFAULT_RAM_REGIONS.some(r => 0x00080000 >= r.start && 0x00080004 <= r.end));
    assert.ok(HPM_DEFAULT_RAM_REGIONS.some(r => 0x40000000 >= r.start && 0x40000004 <= r.end));
    assert.ok(HPM_DEFAULT_RAM_REGIONS.some(r => 0xf0300000 >= r.start && 0xf0300004 <= r.end));
    assert.ok(!HPM_DEFAULT_RAM_REGIONS.some(r => 0x20000000 >= r.start && 0x20000004 <= r.end));

    const mem = new Map([
        [0x01080000, 42],         // counter in AXI_SRAM
        [0x01080004, 0x40001000], // ptr -> SDRAM
        [0x40001000, 0x3fc00000], // *ptr = 1.5f in SDRAM
        [0x00002000, 77],         // custom ILM data variable from ELF section
    ]);
    const server = net.createServer(socket => {
        let buf = '';
        socket.on('data', chunk => {
            buf += chunk.toString('utf8');
            let idx;
            while ((idx = buf.indexOf('\x1a')) !== -1) {
                const cmd = buf.slice(0, idx);
                buf = buf.slice(idx + 1);
                if (cmd.startsWith('ocd_')) {
                    socket.write(`invalid command name "${cmd.split(' ')[0]}"\x1a`);
                    continue;
                }
                const m = /capture \{echo (__livewatch_\d+__); ([^}]+)\}/.exec(cmd);
                const [, marker, inner] = m;
                const mdw = /^mdw (0x[0-9a-f]+) (\d+)$/i.exec(inner);
                const mww = /^mww (0x[0-9a-f]+) (0x[0-9a-f]+)$/i.exec(inner);
                if (mdw) {
                    const addr = parseInt(mdw[1], 16) >>> 0;
                    const count = Number(mdw[2]);
                    const vals = Array.from({ length: count }, (_, i) =>
                        (mem.get((addr + i * 4) >>> 0) ?? 0).toString(16).padStart(8, '0')).join(' ');
                    socket.write(`${marker}\n0x${addr.toString(16)}: ${vals}\n\x1a`);
                } else if (mww) {
                    mem.set(parseInt(mww[1], 16) >>> 0, parseInt(mww[2], 16) >>> 0);
                    socket.write(`${marker}\n\x1a`);
                }
            }
        });
    }).listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    t.after(() => server.close());
    const port = server.address().port;

    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-lw-svc-'));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const elf = path.join(tmp, 'demo.elf');
    await fs.writeFile(elf, 'ELF');

    const service = new LiveWatchService(context, {
        endpoint: async () => ({ host: '127.0.0.1', port }),
        firmware: async () => ({
            path: elf,
            gdb: 'mock-gdb',
            ramRegions: [{ start: 0x00002000, end: 0x00002100 }],
        }),
    });
    t.after(() => service.dispose());

    // Inject mock GDB symbol resolver for deterministic unit testing of polling + pointer deref + write.
    const { createWatchNode } = compileModule('model/watchNode.ts');
    service.gdb = {
        updateConfig() {},
        async resolve(name) {
            if (name === 'counter') return createWatchNode('counter', 'counter', 'uint32_t', 0x01080000, 4, true);
            if (name === 'ilm_var') return createWatchNode('ilm_var', 'ilm_var', 'uint32_t', 0x00002000, 4, true);
            if (name === 'ptr') {
                const ptr = createWatchNode('ptr', 'ptr', 'float *', 0x01080004, 4, true);
                const deref = createWatchNode('*ptr', '*(ptr)', 'float', 0, 4, false);
                deref.pointerDeref = true;
                deref.pointerDerefDepth = 1;
                deref.relativeAddress = 0;
                ptr.children.push(deref);
                return ptr;
            }
            const err = createWatchNode(name, name, '???', 0, 0, true);
            err.error = 'Symbol not found';
            return err;
        },
        async resolveAddress() { return null; },
        async resolveType() { return null; },
        async resolveTypeLayout() { return null; },
    };

    service.setVisible(true);
    await service.connect();
    await service.addWatch('counter');
    await service.addWatch('ilm_var');
    await service.addWatch('ptr');

    // Wait for first poll to populate values.
    for (let i = 0; i < 40; i++) {
        const rows = service.getRows();
        if (rows.find(r => r.name === '*ptr')?.value === '1.50000') break;
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    const rows = service.getRows();
    assert.equal(rows.find(r => r.name === 'counter')?.value, '42');
    assert.equal(rows.find(r => r.name === 'ilm_var')?.value, '77');
    assert.equal(rows.find(r => r.name === 'ptr')?.value, '0x40001000');
    assert.equal(rows.find(r => r.name === '*ptr')?.value, '1.50000');

    // Verify writing a value updates target memory over OpenOCD Tcl.
    const counterRow = rows.find(r => r.name === 'counter');
    await service.writeValue(counterRow.id, '123');
    assert.equal(mem.get(0x01080000), 123);
});

test('managed Live Watch batches only through SBA and sends graph samples after explicit opt-in', async t => {
    const { vscode, context } = mockVscode();
    const { LiveWatchService } = compileModule('service/liveWatchService.ts', { vscode });
    const { createWatchNode } = compileModule('model/watchNode.ts');
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-lw-managed-'));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    const elf = path.join(tmp, 'locked.elf');
    await fs.writeFile(elf, 'fixture');
    let verified = false;
    const writes = [];
    const batches = [];
    const graph = [];
    const access = {
        core: 1,
        cores: [0, 1],
        async probe() { return { state: 'running', widths: [1, 4], verified }; },
        async verify() { verified = true; },
        describe(address, length, mode) {
            if (mode === 'write' && !verified) throw new Error('未验证');
            return { coherent: true };
        },
        async readMany(ranges) {
            batches.push(ranges);
            return ranges.map(({ address }) => ({ bytes: Buffer.from([address & 255, 0, 0, 0]) }));
        },
        async write(address, bytes) { writes.push([address, ...bytes]); },
    };
    const service = new LiveWatchService(context, {
        access: async () => access,
        endpoint: async () => assert.fail('managed mode must not fall back to a raw OpenOCD endpoint'),
        firmware: async () => ({ path: elf, gdb: 'fixture-gdb' }),
        graph: data => graph.push(data),
    });
    t.after(() => service.dispose());
    service.gdb = {
        updateConfig() {},
        async resolve(name) { return createWatchNode(name, name, 'unsigned int', (name === 'a' ? 0x80004 : 0x80008), 4, true); },
        async resolveAddress() { return null; },
        async resolveType() { return null; },
    };
    await service.connect();
    await service.addWatch('a');
    await service.addWatch('b');
    service.setVisible(true);
    async function waitFor(check) {
        for (let i = 0; i < 50 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 20));
        assert.ok(check());
    }
    await waitFor(() => batches.some(batch => batch.length === 2) && service.getRows()[0].value === '4');
    assert.equal(service.getRows()[0].writable, false);
    assert.deepEqual(graph, []);
    const id = service.getRows()[0].id;
    await service.writeValue(id, '18');
    assert.deepEqual(writes, []);
    await service.verifyFirmware();
    assert.equal(service.getRows()[0].writable, true);
    await service.writeValue(id, '19');
    assert.deepEqual(writes, [[0x80004, 19, 0, 0, 0]]);
    assert.equal(service.toggleGraph(id), true);
    await waitFor(() => graph.length);
    assert.deepEqual(graph[0].values, [['Core 1 · a', 4]]);
    service.clearGraph();
    assert.equal(service.hasGraph(), false);
});

const sdkBin = 'D:\\HPM\\sdk_env_v1.13.0\\toolchains\\rv32imac_zicsr_zifencei_multilib_b_ext-win\\bin';
const rvGcc = path.join(sdkBin, 'riscv32-unknown-elf-gcc.exe');
const rvGdb = path.join(sdkBin, 'riscv32-unknown-elf-gdb.exe');
const hasToolchain = existsSync(rvGcc) && existsSync(rvGdb);

test('GdbSymbolResolver resolves real RV32 ELF structs, enums, pointers and LED001 symbols via RISC-V GDB MI', {
    skip: !hasToolchain,
}, async t => {
    const { GdbSymbolResolver } = compileModule('elf/gdbSymbolResolver.ts');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-rv32-gdb-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));

    const cFile = path.join(root, 'watch_test.c');
    const ldFile = path.join(root, 'test.ld');
    const elfFile = path.join(root, 'watch_test.elf');
    await fs.writeFile(ldFile, [
        'ENTRY(_start)',
        'MEMORY { AXI_SRAM (wx) : ORIGIN = 0x01080000, LENGTH = 64K }',
        'SECTIONS { .text : { *(.text*) } > AXI_SRAM .data : { *(.data*) } > AXI_SRAM .bss : { *(.bss*) } > AXI_SRAM }',
    ].join('\n'));
    await fs.writeFile(cFile, [
        '#include <stdint.h>',
        '#include <stdbool.h>',
        'typedef enum { STATE_IDLE = 0, STATE_ACTIVE = 5 } MotorState;',
        'typedef struct Node { int32_t value; struct Node *next; } Node;',
        'typedef struct {',
        '  float kp;',
        '  MotorState state;',
        '  union { uint32_t word; uint16_t half; };',
        '  uint8_t flags[2];',
        '} Controller;',
        'Controller g_ctrl = { 1.5f, STATE_ACTIVE, { 0x12345678u }, { 1, 2 } };',
        'Node g_node = { 99, &g_node };',
        'Node *g_node_ptr = &g_node;',
        'void _start(void) { g_ctrl.state = STATE_ACTIVE; g_node_ptr->value++; }',
    ].join('\n'));
    await exec(rvGcc, [
        '-g', '-O0', '-march=rv32imac_zicsr_zifencei', '-mabi=ilp32',
        '-nostdlib', '-T', ldFile, cFile, '-o', elfFile,
    ], { windowsHide: true });

    const resolver = new GdbSymbolResolver(rvGdb, elfFile);
    const ctrl = await resolver.resolve('g_ctrl');
    assert.equal(ctrl.error, undefined);
    assert.ok(ctrl.address >= 0x01080000 && ctrl.address < 0x01090000);
    assert.ok(ctrl.children.some(c => c.name === 'kp' && c.typeName === 'float'));
    const stateChild = ctrl.children.find(c => c.name === 'state');
    assert.ok(stateChild);
    assert.equal(stateChild.enumValueNames?.['5'], 'STATE_ACTIVE');
    assert.ok(ctrl.children.some(c => c.name === 'word' || c.name === '<union>'));

    const ptr = await resolver.resolve('g_node_ptr');
    assert.equal(ptr.error, undefined);
    assert.equal(ptr.children.length, 1);
    assert.equal(ptr.children[0].pointerDeref, true);
    assert.equal(ptr.children[0].pointerCompositePending, true);

    const layout = await resolver.resolveTypeLayout(ptr.children[0].typeName, ptr.children[0].name, ptr.children[0].expression, 1);
    assert.ok(layout);
    assert.ok(layout.children.some(c => c.name === 'value' && c.typeName === 'int32_t'));

    const missing = await resolver.resolve('no_such_hpm_symbol');
    assert.equal(missing.error, 'Symbol not found');

    const ledElf = 'D:\\HPM\\projects\\LED001\\app\\board_ram_debug\\output\\demo.elf';
    if (existsSync(ledElf)) {
        resolver.updateConfig(rvGdb, ledElf);
        const uartPtr = await resolver.resolve('g_console_uart');
        assert.equal(uartPtr.error, undefined);
        assert.equal(uartPtr.address, 0x010801dc);
        assert.equal(uartPtr.children[0]?.pointerDeref, true);
    }
});

test('media/live-watch.js passes syntax check and uses RISC-V GDB copy', async () => {
    const js = await fs.readFile(path.join(__dirname, '..', 'media', 'live-watch.js'), 'utf8');
    new vm.Script(js);
    assert.doesNotMatch(js, /ARM GDB/);
    assert.match(js, /RISC-V GDB/);
    assert.match(js, /0x01080000-0x0117FFFF/);
});
