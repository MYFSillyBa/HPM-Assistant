'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const hardware = require('../src/hpm-hardware');

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hpm-hardware-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const sdk = path.join(root, 'HPM SDK');
    const scripts = path.join(sdk, 'boards', 'openocd');
    const directory = path.join(sdk, 'boards', 'hpm6750evk2');
    const elf = path.join(root, 'firmware with spaces.elf');
    const env = { HPM_SDK_BASE: sdk };
    await Promise.all(['probes', 'soc', 'boards'].map(sub => fs.mkdir(path.join(scripts, sub), { recursive: true })));
    await fs.mkdir(directory, { recursive: true });
    await Promise.all([
        fs.writeFile(path.join(scripts, 'probes', 'cmsis_dap.cfg'), 'set probe cmsis_dap\n'),
        fs.writeFile(path.join(scripts, 'soc', 'hpm6750-dual-core.cfg'), 'set _TARGET0 cpu0\n'),
        fs.writeFile(path.join(scripts, 'soc', 'hpm6750-single-core.cfg'), 'set _TARGET0 cpu0\n'),
        fs.writeFile(path.join(scripts, 'boards', 'hpm6750evk2.cfg'), 'flash bank xpi0 hpm_xpi 0x80000000 0x400000 1 1 $_TARGET0\n'),
        fs.writeFile(elf, 'fixture ELF'),
    ]);
    return {
        root, elf, scripts,
        environment: { sdk, openocd: process.execPath, gdb: process.execPath, env },
        board: { id: 'hpm6750evk2', directory, openocdSoc: 'hpm6750-dual-core', openocdProbe: 'ft2232' },
    };
}

function commandArgs(args) {
    return args.filter((value, index) => args[index - 1] === '-c');
}

test('DAPLink flash sources SDK JTAG and programming configs and protects Tcl path arguments', async t => {
    const { environment, board, scripts, elf } = await fixture(t);
    const plan = await hardware.createOpenOcdPlan(environment, board, { mode: 'flash', buildType: 'flash_xip', elf, speed: 1500, serial: 'DAPLINK-01' });
    assert.equal(plan.executable, environment.openocd);
    assert.equal(plan.env, environment.env);
    assert.equal(plan.elf, elf);
    assert.equal(plan.probeConfig, path.join(scripts, 'probes', 'cmsis_dap.cfg'));
    assert.equal(plan.socConfig, path.join(scripts, 'soc', 'hpm6750-single-core.cfg'));
    assert.equal(plan.boardConfig, path.join(scripts, 'boards', 'hpm6750evk2.cfg'));
    const commands = commandArgs(plan.args).join('\n');
    assert.match(commands, /set TRANSPORT jtag/);
    assert.match(commands, /\[transport select\].*\$TRANSPORT/);
    assert.match(commands, /adapter speed 1500/);
    assert.match(commands, /adapter serial \{DAPLINK-01\}/);
    assert.match(commands, /bindto 127\.0\.0\.1/);
    assert.match(commands, /flash list/);
    assert.ok(commands.endsWith(`program {${elf.split(path.sep).join('/')}} verify reset exit`));
});

test('DAPLink rejects Flash programming for RAM and secondary-core builds', async t => {
    const { environment, board, elf } = await fixture(t);
    for (const buildType of ['debug', 'ram', 'sec_core_img_release']) {
        await assert.rejects(hardware.createOpenOcdPlan(environment, board, { mode: 'flash', buildType, elf }), /Flash 构建类型/);
    }
});

test('DAPLink diagnoses custom boards containing only commented Flash examples', async t => {
    const { environment, board, root, elf } = await fixture(t);
    const directory = path.join(root, 'board');
    await fs.mkdir(directory);
    const boardConfig = path.join(directory, 'board.cfg');
    await fs.writeFile(boardConfig, '# flash bank xpi0 hpm_xpi 0x80000000 0x400000\n');
    const customBoard = { ...board, id: 'board', directory, searchPath: root };
    await assert.rejects(hardware.createOpenOcdPlan(environment, customBoard, { mode: 'flash', buildType: 'flash_xip', elf }), /board\.cfg.*仅包含注释/);
    const ramPlan = await hardware.createOpenOcdPlan(environment, customBoard, { mode: 'debug', buildType: 'ram', elf });
    assert.equal(ramPlan.boardConfig, boardConfig);
});

test('DAPLink allows a custom board script to source its Flash bank and rejects ambiguous Tcl paths', async t => {
    const { environment, board, root, elf } = await fixture(t);
    const boardConfig = path.join(root, 'custom.cfg');
    await fs.writeFile(boardConfig, 'source [find shared-banks.cfg]\n');
    const plan = await hardware.createOpenOcdPlan(environment, board, { mode: 'flash', buildType: 'flash_xip', elf, boardConfig });
    assert.equal(plan.boardConfig, boardConfig);
    const unsafeElf = path.join(root, 'firmware}.elf');
    await fs.writeFile(unsafeElf, 'fixture ELF');
    await assert.rejects(hardware.createOpenOcdPlan(environment, board, { mode: 'flash', buildType: 'flash_xip', elf: unsafeElf, boardConfig }), /OpenOCD.*路径.*字符/);
});

test('DAPLink launches GDB in VS Code with post-connect target setup per build type', async t => {
    const { environment, board, elf, root } = await fixture(t);
    const ramPlan = await hardware.createOpenOcdPlan(environment, board, { mode: 'debug', buildType: 'ram', elf });
    assert.equal(path.basename(ramPlan.socConfig), 'hpm6750-dual-core.cfg');
    assert.equal(ramPlan.port, 3333);
    assert.match(commandArgs(ramPlan.args).join('\n'), /gdb flash_program disable/);
    const ramConfig = hardware.createDebugConfiguration(environment, ramPlan, { cwd: root, buildType: 'ram' });
    assert.equal(ramConfig.type, 'cppdbg');
    assert.equal(ramConfig.request, 'launch');
    assert.equal(ramConfig.MIMode, 'gdb');
    assert.equal(ramConfig.miDebuggerPath, environment.gdb);
    assert.equal(ramConfig.miDebuggerServerAddress, '127.0.0.1:3333');
    assert.equal(ramConfig.program, elf);
    assert.equal(ramConfig.cwd, root);
    assert.equal(ramConfig.stopAtEntry, true);
    assert.equal(ramConfig.launchCompleteCommand, 'exec-continue');
    assert.deepEqual(ramConfig.postRemoteConnectCommands.map(({ text }) => text), [
        '-interpreter-exec console "monitor reset init"',
        '-target-download',
    ]);
    const flashDebugPlan = await hardware.createOpenOcdPlan(environment, board, { mode: 'debug', buildType: 'flash_xip', elf, port: 3344 });
    const flashConfig = hardware.createDebugConfiguration(environment, flashDebugPlan);
    assert.equal(flashConfig.miDebuggerServerAddress, '127.0.0.1:3344');
    assert.deepEqual(flashConfig.postRemoteConnectCommands.map(({ text }) => text), ['-interpreter-exec console "monitor reset init"']);
});

function serverFixture(script, options = {}) {
    return { executable: process.execPath, args: ['-e', script], cwd: __dirname, env: process.env, port: 3333, ...options };
}

test('GDB server readiness waits for a split listening log and examined target marker', async t => {
    const plan = serverFixture(`
        process.stderr.write('Info : Listening on port 3333');
        setTimeout(() => process.stderr.write(' for gdb connections\\n'), 20);
        setTimeout(() => process.stderr.write('target-ready\\n'), 40);
        setInterval(() => {}, 1000);
    `, { readinessMarker: 'target-ready' });
    const output = [];
    const server = await hardware.startGdbServer(plan, { onOutput: text => output.push(text), timeoutMs: 3000 });
    t.after(() => server.stop());
    assert.equal(server.port, 3333);
    assert.match(output.join(''), /Listening on port 3333 for gdb connections/);
    assert.match(output.join(''), /target-ready/);
    const outcome = await server.stop();
    assert.equal(await server.exited, outcome);
    assert.equal(outcome.signal, 'SIGTERM');
});

test('GDB server reports early OpenOCD exit and startup timeout', async () => {
    await assert.rejects(hardware.startGdbServer(serverFixture(`process.stderr.write('Error: no device found'); process.exitCode = 1;`)), /no device found/);
    await assert.rejects(hardware.startGdbServer(serverFixture(`setInterval(() => {}, 1000);`), { timeoutMs: 100 }), /等待.*3333.*超时/);
});

test('GDB startup cancellation waits for the child to exit', async () => {
    const controller = new AbortController();
    const plan = serverFixture(`
        process.stdout.write('Starting\\n');
        setInterval(() => {}, 1000);
    `);
    await assert.rejects(hardware.startGdbServer(plan, {
        onOutput: () => controller.abort(), signal: controller.signal,
    }), /已取消.*OpenOCD/);
});

test('GDB startup cancellation also stops a process that ignores SIGTERM', { skip: process.platform === 'win32', timeout: 3000 }, async t => {
    const controller = new AbortController();
    const plan = serverFixture(`
        process.on('SIGTERM', () => {});
        process.stdout.write(String(process.pid));
        setInterval(() => {}, 1000);
    `);
    let pid;
    t.after(() => {
        try {
            if (pid) process.kill(pid, 'SIGKILL');
        } catch (error) {
            if (error.code !== 'ESRCH') throw error;
        }
    });
    await assert.rejects(hardware.startGdbServer(plan, {
        onOutput: text => {
            pid = Number(text);
            controller.abort();
        },
        signal: controller.signal,
    }), /已取消.*OpenOCD/);
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
