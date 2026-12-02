'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');
const { isCleanBuildOutput } = require('./project-commands');

const runFile = promisify(execFile);
const isWindows = process.platform === 'win32';
const executableSuffix = isWindows ? '.exe' : '';
const cmakePath = (filename) => isWindows ? filename.replaceAll('\\', '/') : filename;
const configurationTool = path.join(__dirname, 'hpm-catalog.py');
const compilers = {
    gcc: ['riscv32-unknown-elf-gcc', 'riscv32-unknown-elf-gdb'],
    'nds-gcc': ['riscv32-elf-gcc', 'riscv32-elf-gdb'],
    'nds-llvm': ['riscv32-elf-clang', 'riscv32-elf-gdb'],
    zcc: ['zcc', 'riscv32-unknown-elf-gdb']
};
const defaultRules = {
    ram: null,
    flash_xip: null,
    flash_sdram_xip: { 'on-board-ram': ['sdram'] },
    flash_uf2: null,
    flash_sdram_uf2: { 'on-board-ram': ['sdram'] },
    flash_dfu: null,
    flash_sdram_dfu: { 'on-board-ram': ['sdram'] },
    sec_core_img: { feature: ['multicore'] },
    flash_xip_hybrid: { feature: ['hybrid_xpi'] }
};

async function stat(filename) {
    try {
        return await fs.stat(filename);
    } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
        return undefined;
    }
}

async function findFile(candidates) {
    for (const filename of candidates) {
        if ((await stat(filename))?.isFile()) return filename;
    }
    return undefined;
}

async function executable(location, names, label, required = true) {
    const entry = await stat(location);
    if (entry?.isFile()) return location;
    if (entry?.isDirectory()) {
        const candidates = names.flatMap((name) => [path.join(location, name), path.join(location, 'bin', name)]);
        const found = await findFile(candidates);
        if (found) return found;
    }
    if (required) throw new Error('找不到 ' + label + ' 可执行文件（' + location + '）。');
    return undefined;
}

async function readSdkData(python, args, env) {
    try {
        const { stdout } = await runFile(python, ['-B', configurationTool, ...args], {
            env, windowsHide: true, maxBuffer: 16 * 1024 * 1024
        });
        return JSON.parse(stdout);
    } catch (error) {
        const detail = error.stderr?.trim() || error.message;
        throw new Error(`读取 HPM SDK 配置失败。请确认 Python 可导入 PyYAML。\n${detail}`, { cause: error });
    }
}

function childEnvironment(paths) {
    const env = { ...process.env };
    const pathKey = isWindows ? Object.keys(env).find((name) => name.toUpperCase() === 'PATH') : 'PATH';
    const originalPath = env[pathKey];
    if (pathKey) delete env[pathKey];
    const directories = [
        path.dirname(paths.cmake), path.dirname(paths.compiler), path.dirname(paths.python),
        path.join(path.dirname(paths.python), 'Scripts'), path.dirname(paths.ninja),
        paths.openocd && path.dirname(paths.openocd), path.join(paths.root, 'tools', 'scripts')
    ];
    env.PATH = [...new Set(directories), originalPath].filter(Boolean).join(path.delimiter);
    env.HPM_SDK_BASE = cmakePath(paths.sdk);
    env.GNURISCV_TOOLCHAIN_PATH = cmakePath(paths.toolchain);
    env.HPM_SDK_TOOLCHAIN_VARIANT = paths.variant;
    env.PYTHONDONTWRITEBYTECODE = '1';
    return env;
}

async function resolveEnvironment(root, overrides = {}) {
    if (!root?.trim()) throw new Error('请选择 HPM SDK 环境目录。');
    root = path.resolve(root);
    if (!(await stat(root))?.isDirectory()) throw new Error(`找不到 HPM SDK 环境目录（${root}）。`);

    const configFile = path.join(root, 'cmd_params.yaml');
    const pythonNames = ['python3', 'python'].map((name) => name + executableSuffix);
    const standardPython = path.join(root, 'tools', 'python3');
    let metadata = {};
    if (await stat(configFile)) {
        const configuredBootstrap = overrides.python || standardPython;
        const bootstrap = await executable(path.resolve(root, configuredBootstrap), pythonNames, 'Python');
        metadata = await readSdkData(bootstrap, ['config', configFile]);
    }
    const locations = metadata.path || {};
    const locate = (key, configured, fallback) => path.resolve(root, overrides[key] || locations[configured] || fallback);
    const variants = Array.isArray(metadata.env?.HPM_SDK_TOOLCHAIN_VARIANT)
        ? metadata.env.HPM_SDK_TOOLCHAIN_VARIANT : Object.keys(compilers);
    const variant = overrides.variant || variants[0] || 'gcc';
    if (!Object.hasOwn(compilers, variant)) throw new Error(`HPM SDK 工具链类型无效（${variant}）。`);
    const [compilerName, gdbName] = compilers[variant];
    const sdk = locate('sdk', 'HPM_SDK_BASE', 'hpm_sdk');
    const toolchain = locate('toolchain', 'GNURISCV_TOOLCHAIN_PATH', 'toolchains/rv32imac_zicsr_zifencei_multilib_b_ext-win');
    if (!(await stat(path.join(sdk, 'cmake', 'hpm-sdk-config.cmake')))?.isFile()) {
        throw new Error(`找不到 HPM SDK 的 CMake 配置（${sdk}）。`);
    }
    const bin = path.join(toolchain, 'bin');
    const [cmake, ninja, python, openocd, compiler, gdb] = await Promise.all([
        executable(locate('cmake', 'CMAKE', 'tools/cmake'), ['cmake' + executableSuffix], 'CMake'),
        executable(locate('ninja', 'NINJA', 'tools/ninja'), ['ninja' + executableSuffix], 'Ninja'),
        executable(locate('python', 'PYTHON3', 'tools/python3'), pythonNames, 'Python'),
        executable(locate('openocd', 'OPENOCD', 'tools/openocd'), ['openocd' + executableSuffix], 'OpenOCD', Boolean(overrides.openocd)),
        executable(bin, [compilerName + executableSuffix], 'RISC-V 编译器'),
        executable(locate('gdb', 'GDB', bin), [gdbName + executableSuffix], 'RISC-V GDB', Boolean(overrides.gdb))
    ]);
    const paths = { root, sdk, toolchain, cmake, ninja, python, openocd, compiler, gdb, variant };
    const buildTypeRules = metadata['hpm-build-type'] || defaultRules;
    return {
        ...paths,
        env: childEnvironment(paths),
        variants,
        buildTypes: Object.keys(buildTypeRules),
        buildTypeRules,
        profiles: metadata['cmake-build-type'] || ['debug', 'release'],
        defaultBoard: metadata['default-board'],
        defaultSample: metadata['default-sample'],
        defaultBuildTypes: metadata['default-type'] || {},
        doc: await findFile([
            path.join(sdk, 'docs', 'output', 'zh', 'html', 'index.html'),
            path.join(sdk, 'docs', 'index_zh.html'),
            path.join(sdk, 'README_zh.md')
        ])
    };
}

async function readCatalog(environment, { boardRoots = [], appRoots = [] } = {}) {
    return readSdkData(environment.python, ['catalog', environment.sdk, JSON.stringify({ boardRoots, appRoots })], environment.env);
}

function compatibleApplications(applications, board, showSecondary = false) {
    const features = new Set(board?.features || []);
    const excludedSamples = new Set((board?.excludedSamples || []).map((name) => name.replaceAll('\\', '/').toLowerCase()));
    return applications.filter((application) => {
        if (application.core1 && !showSecondary) return false;
        if (!board) return true;
        if ((application.excludedBoards || []).some((name) => name.toLowerCase() === board.id.toLowerCase())) return false;
        if (application.sdkPath && excludedSamples.has(application.sdkPath.toLowerCase())) return false;
        if (application.core1 && !features.has('multicore')) return false;
        return (application.dependencies || []).every((rule) => rule.split('||').some((name) => features.has(name.trim())));
    });
}

function targetName(value) {
    const name = value.trim().toLowerCase();
    if (/^(debug|release)/.test(name)) return `ram_${name}`;
    return /(?:debug|release)$/.test(name) ? name : `${name}_debug`;
}

function compatibleProfiles(environment, board, application, buildType) {
    const rules = environment.buildTypeRules?.[buildType];
    const requiredRam = rules?.['on-board-ram'];
    const requiredFeatures = rules?.feature;
    const lockedType = application?.forcedBuildType || (application?.core1 ? 'sec_core_img' : undefined);
    if (lockedType && buildType !== lockedType) return [];
    if (board && requiredRam?.length && !requiredRam.includes(board.ram)) return [];
    if (board && requiredFeatures?.length && !requiredFeatures.every((item) => board.features?.includes(item))) return [];
    const exclusions = new Set((application?.excludedTargets || []).map(targetName));
    return environment.profiles.filter((profile) => !exclusions.has(`${buildType}_${profile.toLowerCase()}`));
}

function compatibleBuildTypes(environment, board, application) {
    return environment.buildTypes.filter((buildType) => compatibleProfiles(environment, board, application, buildType).length);
}

async function canonical(filename) {
    try {
        return await fs.realpath(filename);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const parent = path.dirname(filename);
        if (parent === filename) throw error;
        return path.join(await canonical(parent), path.basename(filename));
    }
}

function isWithin(parent, child) {
    const relative = path.relative(parent, child);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function equalPaths(left, right) {
    return Boolean(left && right) && path.relative(left, right) === '';
}

async function checkCache(output, expected) {
    const state = await stat(output);
    if (!state) return;
    if (!state.isDirectory() || (await stat(path.join(output, 'CMakeLists.txt')))?.isFile()) {
        throw new Error(`构建目录必须是单独的输出目录（${output}）。`);
    }
    const filename = path.join(output, 'CMakeCache.txt');
    if (!(await stat(filename))?.isFile()) {
        if (!(await isCleanBuildOutput(output))) throw new Error(`构建目录已有其他文件，请选择空目录（${output}）。`);
        return;
    }
    const contents = await fs.readFile(filename, 'utf8');
    const cache = new Map(Array.from(contents.matchAll(/^([^#/\r\n][^:\r\n]*):[^=\r\n]+=([^\r\n]*)/gm),
        ([, key, value]) => [key, value]));
    for (const [key, value, compare, optional = false] of expected) {
        const current = cache.get(key) || '';
        if (optional && !current) continue;
        if (compare ? current !== value && !compare(current, value) : current !== value) {
            throw new Error(`构建目录中的 CMake 缓存与本次选择不一致（${key}）。请选择另一个输出目录（${output}）。`);
        }
    }
}

async function createBuildPlan(environment, { board, application, buildType, profile, output, linker }) {
    if (!board?.yaml || !/^[a-z0-9_][a-z0-9_.+-]*$/i.test(board.id)) throw new Error('请选择有效的 HPM 开发板。');
    if (!application?.directory) throw new Error('请选择 HPM 应用目录。');
    const source = await canonical(path.resolve(application.directory));
    if (!(await stat(path.join(source, 'CMakeLists.txt')))?.isFile()) throw new Error(`找不到应用的 CMakeLists.txt（${source}）。`);
    if (!(await stat(board.yaml))?.isFile()) throw new Error(`找不到开发板配置（${board.yaml}）。`);
    if (!compatibleApplications([application], board, true).length) throw new Error('当前开发板不支持所选 HPM 应用。');
    if (!compatibleBuildTypes(environment, board, application).includes(buildType)) throw new Error('当前开发板和应用不支持所选 HPM 构建类型。');
    if (!compatibleProfiles(environment, board, application, buildType).includes(profile)) throw new Error('当前应用不支持所选 CMake 构建配置。');
    const destination = await canonical(path.resolve(source, output || `${board.id}_${buildType}_${profile}`));
    if (isWithin(destination, source) || isWithin(destination, await canonical(path.resolve(path.dirname(board.yaml))))) {
        throw new Error(`构建目录必须与应用及开发板源码目录分开（${destination}）。`);
    }
    const customLinker = linker?.trim() ? await canonical(path.resolve(source, linker)) : '';
    if (customLinker && !(await stat(customLinker))?.isFile()) throw new Error(`找不到自定义链接脚本（${customLinker}）。`);
    const searchPath = board.searchPath ? await canonical(path.resolve(board.searchPath)) : '';
    await checkCache(destination, [
        ['CMAKE_HOME_DIRECTORY', source, equalPaths],
        ['BOARD', board.id],
        ['HPM_BUILD_TYPE', buildType],
        ['CMAKE_BUILD_TYPE', profile, (left, right) => left.toLowerCase() === right.toLowerCase()],
        ['CMAKE_GENERATOR', 'Ninja'],
        ['BOARD_SEARCH_PATH', searchPath, equalPaths],
        ['CUSTOM_GCC_LINKER_FILE', customLinker, equalPaths],
        ['CMAKE_MAKE_PROGRAM', environment.ninja, equalPaths, true],
        ['CMAKE_C_COMPILER', environment.compiler, equalPaths, true],
        ['python_exec', environment.python, equalPaths, true]
    ]);
    const args = [
        '-S', cmakePath(source), '-B', cmakePath(destination), '-G', 'Ninja',
        `-DCMAKE_MAKE_PROGRAM=${cmakePath(environment.ninja)}`,
        `-Dpython_exec=${cmakePath(environment.python)}`,
        `-DBOARD=${board.id}`, `-DHPM_BUILD_TYPE=${buildType}`, `-DCMAKE_BUILD_TYPE=${profile}`
    ];
    if (searchPath) args.push(`-DBOARD_SEARCH_PATH=${cmakePath(searchPath)}`);
    if (customLinker) args.push(`-DCUSTOM_GCC_LINKER_FILE=${cmakePath(customLinker)}`);
    const command = { executable: environment.cmake, cwd: source, env: environment.env };
    return {
        board, application, buildType, profile, output: destination,
        configure: { ...command, args },
        compile: { ...command, args: ['--build', cmakePath(destination)] }
    };
}

module.exports = { resolveEnvironment, readCatalog, compatibleApplications, compatibleBuildTypes, compatibleProfiles, createBuildPlan };
