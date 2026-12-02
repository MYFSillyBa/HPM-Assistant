'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs/promises');
const os = require('node:os');
const { existsSync } = require('node:fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createMemoryPolicy, decodeSbcs, SbaTarget, pinFirmware } = require('../src/hpm-live-target');

const misc = `
#define ILM_LOCAL_BASE (0x0U)
#define ILM_SIZE_IN_BYTE (0x40000U)
#define DLM_LOCAL_BASE (0x80000U)
#define DLM_SIZE_IN_BYTE (0x40000U)
#define CORE0_ILM_SYSTEM_BASE (0x1000000U)
#define CORE0_DLM_SYSTEM_BASE (0x1040000U)
#define CORE1_ILM_SYSTEM_BASE (0x1180000U)
#define CORE1_DLM_SYSTEM_BASE (0x11C0000U)
`;
const linker = 'AXI_SRAM (wx) : ORIGIN = 0x01080000, LENGTH = 768K - _noncacheable_size';
const sections = [
    { name: '.data', vma: 0x80000, size: 0x100, writable: true },
    { name: '.text', vma: 0x80040, size: 8, executable: true },
    { name: '.rodata', vma: 0x80100, size: 8, writable: false },
    { name: '.bss', vma: 0x1080000, size: 0x100, writable: true },
    { name: '.noncacheable.bss', vma: 0x1080100, size: 0x100, writable: true },
    { name: '.data', vma: 0x80000000, size: 0x100, writable: true },
];

test('SBCS rejects missing/unknown SBA and lists only implemented access widths', () => {
    assert.throws(() => decodeSbcs(0x20000000), /SBA/);
    assert.throws(() => decodeSbcs(0xa0000407), /SBA/);
    assert.deepEqual(decodeSbcs(0x20000405), { addressBits: 32, widths: [1, 4] });
});

test('HPM memory policy maps Core 0 and Core 1 independently and guards writes by section and cache', () => {
    const policy = createMemoryPolicy({ misc, linker, sections, nonCacheable: true });
    assert.equal(policy.resolve(0, 0x80004, 4, 'write').address, 0x1040004);
    assert.equal(policy.resolve(1, 0x80004, 4, 'write').address, 0x11c0004);
    assert.equal(policy.resolve(0, 0x1080004, 4, 'read').coherent, false);
    for (const address of [0x80040, 0x80100, 0x1080000, 0x80000000, 0xf0000000, 0x11c0000]) {
        assert.throws(() => policy.resolve(0, address, 4, 'write'));
    }
    assert.equal(policy.resolve(0, 0x1080100, 4, 'write').coherent, true);
    const noAssertion = createMemoryPolicy({ misc, linker, sections });
    assert.throws(() => noAssertion.resolve(0, 0x1080100, 4, 'write'), /缓存/);
});

test('one long SBA connection batches adjacent variables and blocks unverified or unsafe writes before transport', async t => {
    const commands = [];
    let connected = 0;
    const listener = net.createServer(socket => {
        connected++;
        let pending = '';
        socket.on('data', data => {
            pending += data;
            const parts = pending.split('\x1a');
            pending = parts.pop();
            for (const command of parts) {
                commands.push(command);
                const response = command === 'hpm_live target0 probe' ? 'OK 0x20000407 running'
                    : /^hpm_live target0 read 0x1040000 4 2$/.test(command) ? 'OK 0x04030201 0x08070605'
                    : /^hpm_live target0 write 0x1040004 4 0x4030201$/.test(command) ? 'OK'
                    : 'ERR ' + command;
                socket.write(response + '\x1a');
            }
        });
    }).listen(0, '127.0.0.1');
    await new Promise(resolve => listener.once('listening', resolve));
    t.after(() => listener.close());
    const policy = createMemoryPolicy({ misc, linker, sections });
    const session = new SbaTarget(listener.address().port, [{ core: 0, name: 'target0' }], policy);
    t.after(() => session.close());
    await assert.rejects(session.write(0, 0x80004, Buffer.from([1, 2, 3, 4])), /固件/);
    session.confirmFirmware();
    await assert.rejects(session.write(0, 0x1080000, Buffer.alloc(4)), /缓存/);
    const rows = await session.readMany(0, [{ address: 0x80000, length: 4 }, { address: 0x80004, length: 4 }]);
    assert.deepEqual(rows.map(row => row.bytes.toString('hex')), ['01020304', '05060708']);
    await session.write(0, 0x80004, Buffer.from([1, 2, 3, 4]));
    assert.equal(connected, 1);
    assert.equal(commands.filter(command => command.includes(' read ')).length, 1);
    assert.ok(commands.every(command => !/\b(?:halt|resume|progbuf)\b/.test(command)));
});

test('session ELF is immutable even when the original build is overwritten', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-pin-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const original = path.join(dir, 'firmware.elf');
    await fs.writeFile(original, 'first');
    const pin = await pinFirmware(original, dir);
    t.after(() => pin.close());
    await fs.writeFile(original, 'replacement');
    assert.equal(await fs.readFile(pin.elf, 'utf8'), 'first');
    assert.equal(await pin.matchesSource(), false);
    await pin.close();
    await assert.rejects(fs.stat(pin.elf), { code: 'ENOENT' });
});

const openocd = process.env.HPM_TEST_OPENOCD || 'D:\\HPM\\sdk_env_v1.13.0\\tools\\openocd\\openocd.exe';
test('native HPM Jim Tcl uses the selected target DMI, and does not prefetch past the SBA block', { skip: !existsSync(openocd) }, async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-jim-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const stub = path.join(dir, 'sba.tcl');
    await fs.writeFile(stub, `
set control 0
set transfers 0
set memory(0x1040000) 0x11111111
set memory(0x1040004) 0x22222222
proc fetch {} {
    global memory address value control transfers
    set value $memory([format 0x%x $address])
    incr transfers
    if {$control & 0x10000} {incr address 4}
}
proc fixture1 {group args} {
    global control address value memory
    if {$group eq "curstate"} {return running}
    if {$group ne "riscv"} {error "unexpected target command"}
    lassign $args action reg payload
    switch $action {
        dmi_read {
            if {$reg eq "0x38"} {return [expr {0x20000407 | $control}]}
            if {$reg eq "0x3c"} {
                set last $value
                if {$control & 0x8000} {fetch}
                return $last
            }
        }
        dmi_write {
            if {$reg eq "0x38"} {set control [expr {$payload & 0x1f8000}]; return}
            if {$reg eq "0x39"} {
                set address $payload
                if {$control & 0x100000} {fetch}
                return
            }
            if {$reg eq "0x3c"} {set memory([format 0x%x $address]) $payload; return}
        }
    }
    error "unexpected DMI command"
}
echo "before [hpm_live fixture1 probe]"
echo "read [hpm_live fixture1 read 0x1040000 4 2] transfers=$transfers"
echo "write [hpm_live fixture1 write 0x1040000 4 0x33333333]"
echo "after [hpm_live fixture1 read 0x1040000 4 1]"
`);
    const main = path.resolve(__dirname, '../src/hpm-live-openocd.tcl');
    const args = ['-c', 'noinit', '-f', main, '-f', stub, '-c', 'shutdown'];
    const result = await promisify(execFile)(openocd, args, { windowsHide: true, timeout: 5000 });
    const output = result.stdout + result.stderr;
    assert.match(output, /before OK 0x20000407 running/);
    assert.match(output, /read OK 0x11111111 0x22222222 transfers=2/);
    assert.match(output, /write OK/);
    assert.match(output, /after OK 0x33333333/);
});
