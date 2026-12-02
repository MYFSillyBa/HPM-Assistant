const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const python = (() => {
    for (const candidate of ['python3', 'python']) {
        try {
            return execFileSync(candidate, ['-c', 'import sys, yaml; print(sys.executable)'], {
                encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']
            }).trim();
        } catch {}
    }
})();

function sdk() {
    return require('../src/hpm-sdk');
}

async function fixture(t) {
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'hpm-sdk-test-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const write = async (name, value = '') => {
        const filename = path.join(root, name);
        await fs.mkdir(path.dirname(filename), { recursive: true });
        await fs.writeFile(filename, value);
        return filename;
    };
    return { root, write };
}

test('SDK 环境采用 YAML 路径并只更新子进程环境', { skip: !python }, async (t) => {
    const { root, write } = await fixture(t);
    const suffix = process.platform === 'win32' ? '.exe' : '';
    await write('cmd_params.yaml', [
        'path:', '  HPM_SDK_BASE: sdk tree', '  GNURISCV_TOOLCHAIN_PATH: gcc tree',
        '  CMAKE: alternate cmake', '  NINJA: ninja tree', '  OPENOCD: openocd tree',
        'env:', '  HPM_SDK_TOOLCHAIN_VARIANT: [gcc, nds-gcc]',
        'hpm-build-type:', '  ram: ~', '  flash_sdram_xip: {on-board-ram: [sdram]}',
        'cmake-build-type: [debug, release]', 'default-board: example'
    ].join('\n'));
    await write('sdk tree/cmake/hpm-sdk-config.cmake');
    await write(`gcc tree/bin/riscv32-unknown-elf-gcc${suffix}`);
    const gdb = await write(`gcc tree/bin/riscv32-unknown-elf-gdb${suffix}`);
    const defaultCmake = await write(`alternate cmake/bin/cmake${suffix}`);
    const explicitCmake = await write(`custom/cmake${suffix}`);
    await write(`ninja tree/ninja${suffix}`);
    await write(`openocd tree/openocd${suffix}`);
    const previousSdk = process.env.HPM_SDK_BASE;

    const environment = await sdk().resolveEnvironment(root, { python });
    assert.equal(environment.cmake, defaultCmake);
    assert.equal(environment.gdb, gdb);
    assert.equal(environment.defaultBoard, 'example');
    assert.deepEqual(environment.buildTypes, ['ram', 'flash_sdram_xip']);
    assert.deepEqual(environment.profiles, ['debug', 'release']);
    assert.equal(environment.env.HPM_SDK_BASE, path.join(root, 'sdk tree').replaceAll('\\', '/'));
    assert.equal(process.env.HPM_SDK_BASE, previousSdk);
    assert.equal((await sdk().resolveEnvironment(root, { python, cmake: explicitCmake })).cmake, explicitCmake);
});

test('目录扫描支持自定义开发板并按硬件能力筛选示例', { skip: !python }, async (t) => {
    const { root, write } = await fixture(t);
    const cmake = 'find_package(hpm-sdk REQUIRED HINTS $ENV{HPM_SDK_BASE})\n';
    await write('sdk/boards/evk/evk.yaml', `board:
  soc: HPM6750
  openocd-soc: hpm6750-dual-core
  openocd-probe: ft2232
  feature: [board_gpio_led]
  excluded_samples: [samples/hidden]
  on-board-ram: {type: sdram}
`);
    await write('sdk/boards/evk/CMakeLists.txt');
    await write('sdk/boards/evk/README_zh.rst');
    await write('sdk/soc/HPM6700/HPM6750/soc_modules.list', 'HPMSOC_HAS_HPMSDK_MULTICORE\n');
    await write('sdk/soc/HPM6700/HPM6750/hpm_soc_ip_feature.h', '#define HPM_IP_FEATURE_ADC_SPECIAL 1\n');
    await write('sdk/samples/blink/app.yaml', 'dependency: [board_gpio_led, multicore, board_gpio_key || ip_feature_adc_special]\n');
    await write('sdk/samples/blink/CMakeLists.txt', cmake);
    await write('sdk/samples/no_screen/app.yaml', 'dependency: [board_lcd]\n');
    await write('sdk/samples/no_screen/CMakeLists.txt', cmake);
    await write('sdk/samples/hidden/CMakeLists.txt', cmake);
    await write('sdk/samples/multicore/core1/CMakeLists.txt', `set(HPM_BUILD_TYPE "sec_core_img")\n${cmake}`);
    await write('project/board/board.yaml', 'board: {name: custom, soc: HPM6750}\n');
    await write('project/board/CMakeLists.txt');
    const custom = await write('project/app/CMakeLists.txt', cmake);
    await write('project/app/build/invalid/CMakeLists.txt', `# ${cmake}`);
    await write('project/app/other/CMakeLists.txt', 'message("find_package(hpm-sdk REQUIRED)")\n');
    const { boards, applications } = await sdk().readCatalog({ sdk: path.join(root, 'sdk'), python }, {
        boardRoots: [path.join(root, 'project/board')], appRoots: [path.join(root, 'project')]
    });

    const evk = boards.find((board) => board.id === 'evk');
    const customBoard = boards.find((board) => board.id === 'board');
    assert.equal(evk.openocdProbe, 'ft2232');
    assert.equal(evk.doc, path.join(root, 'sdk/boards/evk/README_zh.rst'));
    assert.equal(customBoard.searchPath, path.join(root, 'project'));
    assert.ok(applications.some((app) => app.directory === path.dirname(custom) && app.custom));
    assert.ok(!applications.some((app) => app.name === 'invalid'));
    assert.deepEqual(sdk().compatibleApplications(applications, evk).map((app) => app.name).sort(), ['app', 'blink']);
    assert.deepEqual(sdk().compatibleApplications(applications, evk, true).map((app) => app.name).sort(), ['app', 'blink', 'multicore/core1']);
});

test('板载 RAM、SoC 特性和配置级排除共同决定可用构建选项', () => {
    const environment = {
        buildTypes: ['ram', 'flash_xip', 'flash_sdram_xip', 'sec_core_img'],
        buildTypeRules: {
            flash_sdram_xip: { 'on-board-ram': ['sdram'] },
            sec_core_img: { feature: ['multicore'] }
        },
        profiles: ['debug', 'release']
    };
    const board = { id: 'evk', features: ['multicore'] };
    const application = { excludedTargets: ['debug', 'release', 'flash_xip_release'] };
    assert.deepEqual(sdk().compatibleBuildTypes(environment, board, application), ['flash_xip', 'sec_core_img']);
    assert.deepEqual(sdk().compatibleProfiles(environment, board, application, 'flash_xip'), ['debug']);
    assert.deepEqual(sdk().compatibleBuildTypes(environment, { ...board, ram: 'sdram' }, { core1: true }), ['sec_core_img']);
});

test('构建计划保留带空格的参数并使用官方 CMake 变量', async (t) => {
    const { root, write } = await fixture(t);
    const source = path.dirname(await write('a project/app/CMakeLists.txt'));
    const boardFile = await write('a project/board/board.yaml');
    const linker = await write('a project/app/custom linker.ld');
    const output = path.join(root, 'a project/app/build');
    const environment = {
        cmake: path.join(root, 'cmake/bin/cmake.exe'), ninja: path.join(root, 'ninja/ninja.exe'),
        python: path.join(root, 'python/python.exe'), env: {}, buildTypes: ['ram'], profiles: ['debug', 'release']
    };
    const board = { id: 'board', directory: path.dirname(boardFile), searchPath: path.join(root, 'a project'), yaml: boardFile };
    const application = { directory: source };
    const options = { board, application, buildType: 'ram', profile: 'debug', output, linker };
    const plan = await sdk().createBuildPlan(environment, options);
    const cmakePath = (filename) => filename.replaceAll('\\', '/');

    assert.equal(plan.configure.executable, environment.cmake);
    assert.deepEqual(plan.configure.args.slice(0, 6), ['-S', cmakePath(source), '-B', cmakePath(output), '-G', 'Ninja']);
    assert.ok(plan.configure.args.includes(`-DBOARD_SEARCH_PATH=${cmakePath(board.searchPath)}`));
    assert.ok(plan.configure.args.includes(`-DCUSTOM_GCC_LINKER_FILE=${cmakePath(linker)}`));
    assert.ok(plan.configure.args.includes('-DHPM_BUILD_TYPE=ram'));
    assert.ok(plan.configure.args.includes('-DCMAKE_BUILD_TYPE=debug'));
    assert.deepEqual(plan.compile.args, ['--build', cmakePath(output)]);
    await assert.rejects(sdk().createBuildPlan(environment, { ...options, output: source }), /构建目录/);

    const cache = await write('a project/app/build/CMakeCache.txt', [
        `CMAKE_HOME_DIRECTORY:INTERNAL=${cmakePath(source)}`,
        'BOARD:UNINITIALIZED=other_board', 'CMAKE_GENERATOR:INTERNAL=Ninja',
        'HPM_BUILD_TYPE:UNINITIALIZED=ram', 'CMAKE_BUILD_TYPE:STRING=debug',
        `BOARD_SEARCH_PATH:PATH=${cmakePath(board.searchPath)}`,
        `CUSTOM_GCC_LINKER_FILE:FILEPATH=${cmakePath(linker)}`
    ].join('\n'));
    await assert.rejects(sdk().createBuildPlan(environment, options), /BOARD/);
    const original = await fs.readFile(cache, 'utf8');
    assert.match(original, /other_board/);
    await fs.writeFile(cache, original.replace('other_board', 'board'));
    assert.equal((await sdk().createBuildPlan(environment, options)).output, output);
    await assert.rejects(sdk().createBuildPlan(environment, { ...options, linker: '' }), /CUSTOM_GCC_LINKER_FILE/);
});
