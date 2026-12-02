'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { analyzeFirmware, analyzeFault, inspectProbe } = require('../src/hpm-inspection');
const { createOpenOcdPlan } = require('../src/hpm-hardware');

async function temporary(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-inspect-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

function firmwareElf() {
    const elf = Buffer.alloc(0x400);
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]).copy(elf);
    elf.writeUInt16LE(2, 16);
    elf.writeUInt16LE(243, 18);
    elf.writeUInt32LE(1, 20);
    elf.writeUInt32LE(0x80003000, 24);
    elf.writeUInt32LE(52, 28);
    elf.writeUInt32LE(0x200, 32);
    elf.writeUInt16LE(52, 40);
    elf.writeUInt16LE(32, 42);
    elf.writeUInt16LE(2, 44);
    elf.writeUInt16LE(40, 46);
    elf.writeUInt16LE(7, 48);
    elf.writeUInt16LE(1, 50);
    const sections = '\0.shstrtab\0.text\0.data\0.bss\0.symtab\0.strtab\0';
    const symbols = '\0main\0callback\0counter\0';
    elf.write(sections, 0x120);
    elf.write(symbols, 0x160);
    const entries = [
        ['.shstrtab', 3, 0, 0, 0x120, sections.length],
        ['.text', 1, 6, 0x80003000, 0x100, 16],
        ['.data', 1, 3, 0x10080, 0x110, 8],
        ['.bss', 8, 3, 0x10084, 0x118, 12],
        ['.symtab', 2, 0, 0, 0x180, 64, 6, 0, 4, 16],
        ['.strtab', 3, 0, 0, 0x160, symbols.length],
    ];
    for (const [index, [name, ...values]] of entries.entries()) {
        [sections.indexOf(name), ...values].forEach((value, field) => elf.writeUInt32LE(value, 0x200 + 40 * (index + 1) + 4 * field));
    }
    [
        [1, 0x100, 0x80003000, 0x80003000, 16, 16],
        [1, 0x110, 0x10080, 0x80003010, 8, 16],
    ].forEach((header, index) => header.forEach((value, field) => elf.writeUInt32LE(value, 52 + 32 * index + 4 * field)));
    [
        ['main', 0x80003000, 12, 0x12, 2],
        ['callback', 0x80003000, 12, 0x22, 2],
        ['counter', 0x10080, 8, 0x11, 3],
    ].forEach(([name, address, size, info, section], index) => {
        const offset = 0x180 + 16 * (index + 1);
        elf.writeUInt32LE(symbols.indexOf(name), offset);
        elf.writeUInt32LE(address, offset + 4);
        elf.writeUInt32LE(size, offset + 8);
        elf.writeUInt8(info, offset + 12);
        elf.writeUInt16LE(section, offset + 14);
    });
    return elf;
}

test('firmware accounts for initialized data at each address and unions overlapping RAM sections', async t => {
    const root = await temporary(t);
    const elf = path.join(root, 'demo.elf');
    const map = path.join(root, 'demo.map');
    await fs.writeFile(elf, firmwareElf());
    await fs.writeFile(map, `Discarded input sections
 .password      0x00010080 0x8 discarded.obj
Memory Configuration

Name Origin Length Attributes
FLASH 0x80000000 0x4000 xr
DLM 0x00010000 0x100 rw
*default* 0x0 0xffffffff

Linker script and memory map
.text           0x80003000 0x10
 .text.main     0x80003000 0x8 obj/main.c.obj
 .text.callback
                0x80003008 0x8 lib/c.a(callback.o)
.data           0x00010080 0x8 load address 0x80003010
 .data.counter  0x00010080 0x8 obj/main.c.obj
.bss            0x00010084 0xc load address 0x80003018
.debug_info     0x00000000 0x100
 .debug_info    0x00000000 0x100 obj/main.c.obj
`);
    const report = await analyzeFirmware({}, { elf });
    assert.equal(report.map, map);
    assert.deepEqual(report.regions.map(({ name, used }) => [name, used]), [['FLASH', 24], ['DLM', 16]]);
    assert.deepEqual(report.sections.map(({ name, lma }) => [name, lma]), [['.text', 0x80003000], ['.data', 0x80003010], ['.bss', null]]);
    assert.deepEqual(report.symbols.map(({ name, kind }) => [name, kind]), [['callback', 'function'], ['main', 'function'], ['counter', 'variable']]);
    assert.deepEqual(report.objects, [{ name: 'obj/main.c.obj', size: 16 }, { name: 'lib/c.a(callback.o)', size: 8 }]);
});

test('ELF without a linker map retains exact sections and does not invent memory capacity', async t => {
    const root = await temporary(t);
    const elf = path.join(root, 'stripped.elf');
    await fs.writeFile(elf, firmwareElf());
    const report = await analyzeFirmware({}, { elf });
    assert.equal(report.map, undefined);
    assert.equal(report.regions.reduce((sum, region) => sum + region.used, 0), 40);
    assert.ok(report.regions.every(region => region.length === null));
    assert.match(report.notes.join(' '), /容量/);
});

test('fault analysis separates interrupt bit and unavailable source evidence', async t => {
    const root = await temporary(t);
    const elf = path.join(root, 'demo.elf');
    await fs.writeFile(elf, firmwareElf());
    const fault = await analyzeFault({}, { elf, mcause: '-2147483637', mepc: '0x80003000', mtval: 0 });
    assert.equal(fault.code, 11);
    assert.equal(fault.interrupt, true);
    assert.equal(fault.mcause, '0x8000000b');
    assert.match(fault.description, /外部中断/);
    assert.match(fault.evidence.join(' '), /\.text/);
    const exception = await analyzeFault({}, { elf, mcause: '5', mepc: '0x80003000', mtval: '0xf0040000' });
    assert.match(exception.description, /加载访问异常/);
    assert.match(exception.evidence.join(' '), /0xf0040000/);
    await assert.rejects(analyzeFault({}, { elf, mcause: '0x100000000', mepc: '0' }), /RV32/);
});

test('default probe self-check reports a commented flash bank without examining the target', async t => {
    const root = await temporary(t);
    const sdk = path.join(root, 'sdk');
    const scripts = path.join(sdk, 'boards', 'openocd');
    const directory = path.join(root, 'board');
    await Promise.all([path.join(scripts, 'probes'), path.join(scripts, 'soc'), directory].map(file => fs.mkdir(file, { recursive: true })));
    await Promise.all([
        fs.writeFile(path.join(scripts, 'probes', 'cmsis_dap.cfg'), '# cmsis dap'),
        fs.writeFile(path.join(scripts, 'soc', 'hpm6750-single-core.cfg'), '# soc'),
        fs.writeFile(path.join(directory, 'board.cfg'), '# flash bank xpi0 hpm_xpi 0x80000000 0x400000'),
    ]);
    const report = await inspectProbe({ sdk, openocd: process.execPath }, { id: 'board', directory, searchPath: root, openocdSoc: 'hpm6750-single-core' });
    assert.equal(report.script.status, 'ok');
    assert.equal(report.target.status, 'skipped');
    assert.equal(report.flash.status, 'failed');
    assert.match(report.flash.message, /注释/);

    const plan = await createOpenOcdPlan({ sdk, openocd: process.execPath }, {
        id: 'board', directory, searchPath: root, openocdSoc: 'hpm6750-dual-core',
    }, { mode: 'inspection' });
    assert.equal(path.basename(plan.socConfig), 'hpm6750-single-core.cfg');
    const commands = plan.args.filter((_value, index) => plan.args[index - 1] === '-c');
    for (const service of ['gdb', 'tcl', 'telnet']) assert.ok(commands.some(command => command.includes(`${service} port disabled`)));
    assert.ok(commands.some(command => command.includes('was_examined')));
    assert.ok(commands.every(command => !/(?:^|;\s*)(?:reset|program|flash write_image)\b/.test(command)));
});
