'use strict';

const fs = require('node:fs/promises');
const { realpath: nativeRealpath } = require('node:fs');
const { promisify } = require('node:util');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const realpathNative = promisify(nativeRealpath.native);
const vscode = require('vscode');
const sdk = require('./hpm-sdk');
const hardware = require('./hpm-hardware');
const runtime = require('./hpm-runtime');
const inspection = require('./hpm-inspection');
const { readHpmElf } = require('./hpm-elf');
const { createMemoryPolicy, loadSoCMemory, pinFirmware, SbaTarget } = require('./hpm-live-target');
const { parseGccDiagnostics, planClangd } = require('./developer-features');
const { findFirmware, findIdeFiles, requestCodeModel, runProcess, suggestOutput } = require('./project-commands');
const { WorkbenchNavigation, viewId, commandId, pages } = require('./sidebar');

const preferencesKey = 'hpmAssistant.projectTools';
const tools = ['sdk', 'toolchain', 'cmake', 'ninja', 'python', 'openocd', 'gdb', 'variant'];
const fields = ['board', 'app', 'buildType', 'profile', 'outputParent', 'folder', 'speed', 'serial', 'port', 'transport'];
const pickers = {
    sdkRoot: ['选择 HPM SDK 环境目录'],
    boardRoot: ['选择自定义板或其父目录'],
    appRoot: ['选择自定义应用或其父目录'],
    outputParent: ['选择构建输出的父目录'],
    linker: ['选择 GCC 链接脚本', { 'GCC linker': ['ld'] }],
    socConfig: ['选择 OpenOCD 芯片配置', { 'OpenOCD': ['cfg'] }],
    boardConfig: ['选择 OpenOCD 板级配置', { 'OpenOCD': ['cfg'] }],
};
const jobs = {
    generate: '正在生成工程…', compile: '正在编译…',
    flash: '正在准备烧录…', debug: '正在准备调试…', server: '正在启动 GDB Server…',
    stopServer: '正在停止 GDB Server…', localize: '正在本地化 SDK…', unlocalize: '正在还原 SDK…',
    inspectProbe: '正在检查探针配置…', connectProbe: '正在连接 HPM 目标…',
    firmwareReport: '正在分析固件内存…', faultReport: '正在解析 RISC-V 异常…',
    tasks: '正在读取 FreeRTOS 任务…',
    clangd: '正在检查 clangd 配置…', restoreHistory: '正在准备恢复预览…',
};
const mainActions = ['compile', 'flash', 'debug'];
const supportedFocus = ['build-settings', 'source-settings', 'environment-settings', 'probe-settings',
    'clangd-settings', 'history-settings', 'serial-tools', 'firmware-tools', 'runtime-tools'];

function optionalInteger(value) {
    const text = value?.trim();
    if (!text) return undefined;
    return /^\d+$/.test(text) ? Number(text) : NaN;
}

function registerProjectTools(context, sources) {
    const project = new ProjectPanel(context, sources);
    const navigation = new WorkbenchNavigation();
    context.subscriptions.push(project, project.output, project.problems, navigation,
        vscode.window.registerTreeDataProvider(viewId, navigation),
        vscode.commands.registerCommand(commandId, (page, focus) => project.open(page, focus)),
        vscode.commands.registerCommand('hpmAssistant.openLiveWatch', () => project.perform(() => project.openLiveWatch())),
        ...mainActions.map(action => vscode.commands.registerCommand('hpmAssistant.' + action,
            () => project.perform(() => project.runFromCommand(action)))),
        vscode.window.onDidChangeActiveTextEditor(() => void project.updateShortcuts()),
        vscode.workspace.onDidChangeWorkspaceFolders(() => {
            navigation.refresh();
            void project.updateShortcuts();
            project.refreshPending = true;
            project.drainWorkspaceRefresh();
            project.liveWatch?.updateProject();
        }),
        vscode.debug.onDidStartDebugSession(session => {
            if (project.debugId && session.configuration.hpmAssistantSession === project.debugId) {
                project.debugSession = session;
            }
        }),
        vscode.debug.onDidTerminateDebugSession(session => {
            if (project.debugId && session.configuration.hpmAssistantSession === project.debugId) {
                void project.perform(() => project.stopServer(false));
            }
        }),
    );
    void project.updateShortcuts();
    return project;
}

class ProjectPanel {
    constructor(context, sources) {
        this.context = context;
        this.sources = sources;
        this.sourceProjects = [];
        this.page = 'overview';
        this.log = '';
        this.output = vscode.window.createOutputChannel('HPM助手 · 项目构建');
        this.problems = vscode.languages.createDiagnosticCollection('hpm-assistant');
        this.liveChanges = new vscode.EventEmitter();
        this.diagnosticFiles = new Map();
        this.form = {
            buildType: 'ram', profile: 'debug', port: '3333', transport: 'jtag',
            ...context.globalState.get(preferencesKey, {}),
        };
        this.catalog = { boards: [], applications: [] };
        this.status = '请选择 HPM SDK 环境。';
        try {
            const { LiveWatchController } = require('../vendor/live-watch/dist/controller.cjs');
            const panel = this;
            this.liveWatch = new LiveWatchController(context, {
                get language() { return panel.form.language === 'en' ? 'en' : 'zh-CN'; },
                get folder() { return panel.activeWorkspaceFolder(); },
                ensureEnvironment: () => panel.ensureLiveWatchEnvironment(),
                liveWatchEnvironment: core => panel.liveWatchEnvironment(core),
                liveAccess: core => panel.getLiveAccess(core),
                liveCores: () => panel.getLiveCores(),
                liveFirmware: (core, source) => panel.liveFirmware(core, source),
                graphStart: () => panel.sources.graphs?.open(),
                graphSample: sample => panel.sources.graphs?.sample(sample),
                graphStop: () => panel.sources.graphs?.stop(),
                output: this.output,
            });
        } catch (error) {
            if (error.code !== 'ENOENT' && error.code !== 'MODULE_NOT_FOUND') {
                this.output.appendLine('实时变量查看初始化失败：' + error.message);
            }
        }
    }

    activeWorkspaceFolder() {
        const directory = this.selection().application?.directory;
        if (directory) {
            const matched = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(directory));
            if (matched) return matched;
        }
        return (vscode.workspace.workspaceFolders ?? []).find(folder => folder.uri.scheme === 'file');
    }

    firmwarePlanKey(environment, selection) {
        return environment && selection.output && JSON.stringify([
            environment.sdk, environment.compiler, environment.ninja, environment.python, selection.board.directory,
            selection.application.directory, selection.output, selection.buildType, selection.profile, selection.linker,
        ]);
    }

    async ensureLiveWatchEnvironment() {
        if (this.loading && this.refreshPromise) {
            await this.refreshPromise.catch(() => {});
        } else if (!this.environment && !this.loading && !this.liveWatchBootstrapped) {
            this.liveWatchBootstrapped = true;
            await this.refresh().catch(() => {});
        }
        const settings = this.selection();
        const key = this.firmwarePlanKey(this.environment, settings);
        if (key && this.firmware?.key !== key) {
            const firmware = { key, loading: false, files: [] };
            this.firmware = firmware;
            await sdk.createBuildPlan(this.environment, settings).then(findFirmware).then(files => {
                firmware.files = files;
            }, () => {});
        }
    }

    liveWatchEnvironment(core = 0) {
        const session = this.runtimeSession;
        const environment = session?.environment ?? this.environment;
        const pin = session?.pins.get(core);
        const elfPath = session ? pin?.elf : (this.firmware?.files?.length === 1 ? this.firmware.files[0] : undefined);
        return {
            gdb: environment?.gdb,
            compiler: environment?.compiler,
            env: environment?.env,
            managed: Boolean(session),
            elfPath, original: pin?.original,
        };
    }

    async openLiveWatch() {
        if (!this.liveWatch) {
            throw new Error('缺少实时变量查看组件，开发环境请先运行 npm run build:live-watch。');
        }
        await this.liveWatch.open();
    }

    async open(page = 'overview', focus) {
        if (pages.has(page)) this.page = page;
        this.focus = supportedFocus.includes(focus)
            ? focus : undefined;
        if (this.panel) {
            this.panel.reveal();
            this.publish();
            return;
        }
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const panel = vscode.window.createWebviewPanel(
            'hpmAssistant.projectTools', 'HPM助手 · 工作台', vscode.ViewColumn.Active,
            { enableScripts: true, localResourceRoots: [media], retainContextWhenHidden: true },
        );
        this.panel = panel;
        this.panelReady = false;
        panel.iconPath = vscode.Uri.joinPath(media, 'activity.svg');
        const messages = panel.webview.onDidReceiveMessage(message => {
            void this.perform(() => this.receive(message));
        });
        const visibility = panel.onDidChangeViewState(() => {
            void this.updateShortcuts();
        });
        panel.onDidDispose(() => {
            messages.dispose();
            visibility.dispose();
            if (this.panel === panel) {
                this.panel = undefined;
                this.panelReady = false;
                void this.updateShortcuts();
            }
        });
        void this.updateShortcuts();
        try {
            const template = await fs.readFile(vscode.Uri.joinPath(media, 'project.html').fsPath, 'utf8');
            const tokens = {
                CSP: panel.webview.cspSource,
                NONCE: randomUUID(),
                STYLE: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'project.css')),
                SCRIPT: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'project.js')),
                ICON: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, 'icon.png')),
            };
            if (this.panel === panel) panel.webview.html = template.replace(/@@(CSP|NONCE|STYLE|SCRIPT|ICON)@@/g, (_, key) => tokens[key]);
        } catch (error) {
            this.report(error);
        }
    }

    dispose() {
        this.liveWatch?.dispose();
        this.liveChanges.dispose();
        this.panel?.dispose();
        void this.stopServer(false);
    }

    post(message) {
        if (this.panel) void this.panel.webview.postMessage(message);
    }

    write = chunk => {
        this.output.append(chunk);
        this.log = (this.log + chunk).slice(-1_000_000);
        this.post({ type: 'log', chunk });
    };

    report(error) {
        const detail = error instanceof Error ? error.message : String(error);
        this.status = detail;
        this.statusKind = 'error';
        this.write('\n' + detail + '\n');
        this.publish();
    }

    async perform(action) {
        try {
            await action();
        } catch (error) {
            this.report(error);
        }
    }

    async updateShortcuts() {
        const pending = {};
        this.shortcutCheck = pending;
        const enabled = Boolean(this.panel?.active) || await this.sources.activeHpm().catch(() => false);
        if (this.shortcutCheck === pending) {
            await vscode.commands.executeCommand('setContext', 'hpmAssistant.shortcutsActive', enabled);
        }
    }

    async runFromCommand(action) {
        if (!this.environment && !this.loading) await this.refresh();
        if (this.busy || this.loading) return;
        await this.open('overview');
        await this.runAction(action);
    }

    workspaceRoots() {
        return (vscode.workspace.workspaceFolders ?? [])
            .filter(folder => folder.uri.scheme === 'file').map(folder => folder.uri.fsPath);
    }

    drainWorkspaceRefresh() {
        if (this.refreshPending && this.panelReady && !this.busy && !this.loading) {
            void this.perform(() => this.refresh());
        }
    }

    refresh() {
        if (this.loading && this.refreshPromise) return this.refreshPromise;
        this.loading = true;
        this.refreshPending = false;
        this.firmware = undefined;
        this.publish();
        this.refreshPromise = (async () => {
            try {
            this.sourceProjects = await this.sources.listProjects().catch(error => {
                this.write('\n' + error.message + '\n');
                return [];
            });
            if (!this.form.sdkRoot) {
                const candidates = [
                    vscode.workspace.getConfiguration('hpmAssistant').get('sdkEnv'),
                    process.env.HPM_SDK_BASE && path.dirname(process.env.HPM_SDK_BASE),
                    'D:\\HPM\\sdk_env_v1.13.0',
                ].filter(Boolean);
                for (const candidate of candidates) {
                    try {
                        await fs.access(path.join(candidate, 'cmd_params.yaml'));
                        this.form.sdkRoot = candidate;
                        break;
                    } catch (error) {
                        if (error.code !== 'ENOENT') throw error;
                    }
                }
            }
            this.environment = undefined;
            this.catalog = { boards: [], applications: [] };
            if (!this.form.sdkRoot) {
                this.status = '请选择 HPM SDK 环境。';
                this.statusKind = 'neutral';
                return;
            }
            const environment = await sdk.resolveEnvironment(this.form.sdkRoot, this.form.overrides);
            const apps = this.workspaceRoots().flatMap(root =>
                path.basename(root).toLowerCase() === 'app' ? [root] : [path.join(root, 'app')]);
            const boards = apps.map(app => path.join(path.dirname(app), 'board'));
            const present = async entries => (await Promise.all(entries.map(async directory => {
                try {
                    return (await fs.stat(directory)).isDirectory() ? directory : undefined;
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                    return undefined;
                }
            }))).filter(Boolean);
            this.catalog = await sdk.readCatalog(environment, {
                boardRoots: [...await present(boards), ...[this.form.boardRoot].filter(Boolean)],
                appRoots: [...await present(apps), ...[this.form.appRoot].filter(Boolean)],
            });
            this.environment = environment;
            this.reconcileHardware();
            this.status = 'SDK 环境就绪。';
            this.statusKind = 'success';
            this.save();
            } finally {
                this.loading = false;
                this.refreshPromise = undefined;
                this.publish();
                this.liveWatch?.updateProject();
                this.drainWorkspaceRefresh();
            }
        })();
        return this.refreshPromise;
    }

    selection() {
        const { boards, applications } = this.catalog;
        const active = applications.find(app => app.directory === this.form.app) ??
            applications.find(app => app.custom);
        const nearby = active?.custom ? boards.find(board => board.searchPath &&
            path.relative(board.searchPath, path.dirname(active.directory)) === '') : undefined;
        const board = boards.find(candidate => candidate.directory === this.form.board) ?? nearby ??
            boards.find(candidate => candidate.id === this.environment?.defaultBoard) ?? boards[0];
        const apps = board ? sdk.compatibleApplications(applications, board, this.form.showSecondary) : [];
        const application = apps.find(candidate => candidate.directory === this.form.app) ??
            apps.find(candidate => candidate.directory === active?.directory) ??
            apps.find(candidate => path.basename(candidate.directory) === this.environment?.defaultSample) ??
            apps[0];
        const types = this.environment && board && application
            ? sdk.compatibleBuildTypes(this.environment, board, application) : [];
        const buildType = types.includes(this.form.buildType) ? this.form.buildType : types[0];
        const profiles = buildType && this.environment
            ? sdk.compatibleProfiles(this.environment, board, application, buildType) : [];
        const profile = profiles.includes(this.form.profile) ? this.form.profile : profiles[0];
        const settings = { board, application, buildType, profile, linker: this.form.linker };
        let output = '';
        let problem = '';
        try {
            if (this.form.outputParent && !path.isAbsolute(this.form.outputParent)) {
                throw new Error('共用输出父目录需要使用绝对路径。');
            }
            output = suggestOutput({
                ...settings, parent: this.form.outputParent, folder: this.form.folder,
                defaultParent: path.join(os.homedir(), 'HPMBuild'),
            });
        } catch (error) {
            problem = error.message;
        }
        return { ...settings, boards, apps, types, profiles, output, problem };
    }

    sourceProject(application) {
        const app = application && this.sourceProjects.find(project => path.relative(project.app, application.directory) === '');
        return app ?? (this.sourceProjects.length === 1 ? this.sourceProjects[0] : undefined);
    }

    queueFirmware(selection) {
        const environment = this.environment;
        const key = this.firmwarePlanKey(environment, selection);
        if (this.firmware?.key === key) return;
        const firmware = { key, loading: Boolean(key), files: [] };
        this.firmware = firmware;
        if (!key) return;
        void sdk.createBuildPlan(environment, selection).then(findFirmware).then(files => {
            firmware.files = files;
        }, () => {}).then(() => {
            firmware.loading = false;
            if (this.firmware === firmware) {
                this.publish();
                this.liveWatch?.updateProject();
            }
        });
    }

    publish() {
        if (!this.panelReady) return;
        const s = this.selection();
        this.queueFirmware(s);
        const directory = s.application?.directory;
        const projectDirectory = directory && s.application.custom && path.basename(directory).toLowerCase() === 'app'
            ? path.dirname(directory) : directory;
        const workspace = (vscode.workspace.workspaceFolders ?? []).find(folder => folder.uri.scheme === 'file');
        const source = this.sourceProject(s.application);
        const focus = this.focus;
        this.focus = undefined;
        const choices = entries => entries.map(entry => ({ value: entry.directory, label: entry.name ?? entry.id }));
        this.post({
            type: 'state',
            page: this.page, focus,
            title: projectDirectory && projectDirectory !== directory ? path.basename(projectDirectory)
                : s.application?.name ?? workspace?.name ?? 'HPM助手',
            workspacePath: projectDirectory ?? workspace?.uri.fsPath,
            boardName: s.board?.name ?? s.board?.id,
            firmware: this.firmware?.files ?? [], checkingFirmware: Boolean(this.firmware?.loading),
            sourcePath: source && path.join(source.app, 'CMakeLists.txt'),
            canPreviewSources: this.sourceProjects.length > 0,
            hasOtherSourceProjects: Boolean(source) && this.sourceProjects.length > 1,
            form: {
                ...this.form, board: s.board?.directory, app: s.application?.directory,
                buildType: s.buildType, profile: s.profile, overrides: this.form.overrides ?? {},
            },
            boards: choices(s.boards), apps: choices(s.apps), types: s.types, profiles: s.profiles,
            variants: this.environment?.variants ?? ['gcc', 'nds-gcc', 'nds-llvm', 'zcc'],
            output: s.output, problem: s.problem, sdkReady: Boolean(this.environment),
            boardReady: Boolean(s.board), canBuild: Boolean(s.output),
            flash: s.buildType?.startsWith('flash_'), canDebug: s.buildType === 'ram' || s.buildType?.startsWith('flash_'),
            hasDocs: { sdk: Boolean(this.environment?.doc), board: Boolean(s.board?.doc), app: Boolean(s.application?.doc) },
            status: this.busy ?? (this.loading ? '正在检测 SDK 环境…' : this.status),
            statusKind: this.busy || this.loading ? 'neutral' : this.statusKind,
            busy: Boolean(this.busy || this.loading), server: this.server ? this.server.port : undefined,
        });
    }

    save() {
        void this.context.globalState.update(preferencesKey, this.form).then(undefined, error => this.report(error));
    }

    reconcileHardware() {
        const board = this.selection().board;
        if (!board || !this.environment) return;
        const scope = JSON.stringify([this.environment.sdk, board.directory]);
        if (this.form.hardwareScope !== scope) {
            for (const key of ['socConfig', 'boardConfig', 'speed']) delete this.form[key];
            this.form.hardwareScope = scope;
        }
    }

    updateForm(form) {
        if (!form || typeof form !== 'object') return;
        for (const key of fields) {
            if (typeof form[key] === 'string' && form[key].length <= 4096) this.form[key] = form[key];
        }
        if (typeof form.showSecondary === 'boolean') this.form.showSecondary = form.showSecondary;
        if (form.language === 'en' || form.language === 'zh') this.form.language = form.language;
    }

    async browse(field) {
        const [title, filters] = pickers[field];
        const picked = await vscode.window.showOpenDialog({
            title, filters, canSelectFiles: Boolean(filters), canSelectFolders: !filters, canSelectMany: false,
            defaultUri: this.form[field] ? vscode.Uri.file(this.form[field]) : undefined,
        });
        if (!picked?.[0]) return;
        this.form[field] = picked[0].fsPath;
        if (field === 'sdkRoot') this.form.overrides = {};
        if (['sdkRoot', 'boardRoot', 'appRoot'].includes(field)) {
            if (field === 'boardRoot') this.form.board = '';
            if (field === 'appRoot') this.form.app = '';
            await this.refresh();
        }
    }

    async receive(message) {
        const action = message?.action;
        if (action === 'ready') {
            this.panelReady = true;
            this.post({ type: 'replaceLog', chunk: this.log });
            this.publish();
            if ((!this.environment || this.refreshPending) && !this.busy) await this.refresh();
            return;
        }
        if (action === 'navigate' && pages.has(message.field)) {
            this.page = message.field;
            this.publish();
            return;
        }
        if (action === 'showLog' || action === 'guide' || action === 'exportLog') {
            await this.auxiliary(action);
            return;
        }
        if (this.busy || this.loading) return;
        const previousLanguage = this.form.language;
        this.updateForm(message?.form);
        this.reconcileHardware();
        if (this.form.language !== previousLanguage) this.liveWatch?.refresh();
        if (action === 'form') {
            this.save();
            this.publish();
            this.liveWatch?.updateProject();
            return;
        }
        if (action === 'refresh') {
            await this.refresh();
        } else if (action === 'browse' && Object.hasOwn(pickers, message.field)) {
            await this.browse(message.field);
        } else if (action === 'clearPath' && Object.hasOwn(pickers, message.field) && message.field !== 'sdkRoot') {
            delete this.form[message.field];
            if (['boardRoot', 'appRoot'].includes(message.field)) await this.refresh();
        } else if (action === 'environment') {
            const overrides = message.form?.overrides;
            this.form.overrides = Object.fromEntries(tools.flatMap(key => {
                const value = overrides?.[key];
                return typeof value === 'string' && value.trim() && value.length <= 4096 ? [[key, value.trim()]] : [];
            }));
            await this.refresh();
        } else if (Object.hasOwn(jobs, action)) {
            await this.runAction(action, message);
        } else {
            await this.auxiliary(action, message);
        }
        this.save();
        this.publish();
    }

    async runAction(action, message) {
        this.busy = jobs[action];
        this.publish();
        try {
            const result = await this.runJob(action, message);
            if (result) {
                this.status = result;
                this.statusKind = 'success';
                this.write('\n' + result + '\n');
            }
        } finally {
            if (['compile', 'generate', 'localize', 'unlocalize'].includes(action)) {
                this.firmware = undefined;
                this.liveWatch?.updateProject();
            }
            this.busy = undefined;
            this.publish();
            this.drainWorkspaceRefresh();
        }
    }

    async run(command, onOutput) {
        this.write('\n> ' + [command.executable, ...command.args].map(arg =>
            /\s/.test(arg) ? JSON.stringify(arg) : arg).join(' ') + '\n');
        await runProcess(command, chunk => {
            this.write(chunk);
            onOutput?.(chunk);
        });
    }

    async configure(plan, onOutput) {
        await requestCodeModel(plan.output);
        const flag = '-DCUSTOM_GCC_LINKER_FILE=';
        const linker = plan.configure.args.find(arg => arg.startsWith(flag))?.slice(flag.length);
        let output = '';
        await this.run(plan.configure, chunk => {
            if (linker) output = (output + chunk).slice(-100_000);
            onOutput?.(chunk);
        });
        const actual = [...output.matchAll(/^-- GNU ld linker script: (.+)\r?$/gm)].at(-1)?.[1].trim();
        if (actual && path.relative(path.resolve(plan.configure.cwd, actual), linker) !== '') {
            throw new Error('应用的 CMake 配置选择了另一个链接脚本：' + actual);
        }
    }

    openOcdOptions() {
        const { speed, serial, port, transport, socConfig, boardConfig } = this.form;
        return { speed: optionalInteger(speed), serial: serial?.trim(), port: optionalInteger(port), transport, socConfig, boardConfig };
    }

    async openOcd(board, mode, buildType, elf) {
        const options = this.openOcdOptions();
        if (mode === 'server' || mode === 'debug') {
            do {
                options.tclPort = await runtime.freeLoopbackPort();
            } while (options.tclPort === (options.port ?? 3333));
        }
        return hardware.createOpenOcdPlan(this.environment, board, {
            ...options, mode, buildType, elf,
        });
    }

    async flash(plan, elf) {
        const command = await this.openOcd(plan.board, 'flash', plan.buildType, elf);
        const confirm = '开始烧录';
        const answer = await vscode.window.showWarningMessage('使用 DAPLink 烧录 Flash？', {
            modal: true,
            detail: [
                '开发板：' + plan.board.name,
                '固件：' + elf,
                '探针：DAPLink / CMSIS-DAP' + (this.form.serial ? ' · ' + this.form.serial : ''),
                '芯片脚本：' + command.socConfig,
                '板级脚本：' + command.boardConfig,
            ].join('\n'),
        }, confirm);
        if (answer !== confirm) return false;
        await this.run(command);
        return true;
    }

    async startServer(command, settings, pinned) {
        if (this.server) throw new Error('DAPLink 正由 GDB Server 使用，请先停止服务。');
        this.write('\n> OpenOCD ' + command.args.join(' ') + '\n');
        const server = await hardware.startGdbServer(command, { onOutput: this.write });
        this.server = server;
        const runtimeSession = { server, environment: this.environment, settings,
            pins: new Map(pinned ? [[0, pinned]] : []), buildType: settings.buildType };
        this.runtimeSession = runtimeSession;
        this.liveChanges.fire();
        this.liveWatch?.updateServer();
        void server.exited.then(async ({ code, signal, error }) => {
            if (this.server !== server || this.stoppingServer) return;
            const session = this.debugSession;
            this.runtimeSession = undefined;
            await this.closeRuntime(runtimeSession);
            this.server = undefined;
            this.debugId = undefined;
            this.debugSession = undefined;
            this.liveWatch?.updateServer();
            this.liveChanges.fire();
            if (session) await vscode.debug.stopDebugging(session);
            this.report(error ?? new Error('GDB Server 已退出，退出状态 ' + (code ?? signal) + '。'));
        }).catch(error => this.report(error));
        return server;
    }

    async closeRuntime(session) {
        if (!session) return;
        session.closed = true;
        session.target?.close();
        await Promise.allSettled([...session.pins.values()].map(pin => pin.close()));
    }

    stopServer(stopDebug = true) {
        if (this.stoppingServer) return this.stoppingServer;
        const server = this.server;
        const session = this.debugSession;
        const runtimeSession = this.runtimeSession;
        this.runtimeSession = undefined;
        if (!server && !session) return Promise.resolve();
        this.stoppingServer = Promise.resolve().then(async () => {
            try {
                if (stopDebug && session) await vscode.debug.stopDebugging(session);
            } finally {
                try { if (server) await server.stop(); }
                finally { await this.closeRuntime(runtimeSession); }
            }
        }).finally(() => {
            this.server = undefined;
            this.debugId = undefined;
            this.debugSession = undefined;
            this.stoppingServer = undefined;
            this.liveWatch?.updateServer();
            this.liveChanges.fire();
            this.publish();
        });
        return this.stoppingServer;
    }

    async chooseFile(files) {
        if (files.length === 1) return files[0];
        return (await vscode.window.showQuickPick(files.map(file => ({ label: path.basename(file), description: file })),
            { placeHolder: '选择要使用的文件' }))?.description;
    }

    async publishDiagnostics(plan, logs) {
        const grouped = new Map();
        const seen = new Set();
        const severity = {
            error: vscode.DiagnosticSeverity.Error, warning: vscode.DiagnosticSeverity.Warning,
            note: vscode.DiagnosticSeverity.Information,
        };
        for (const [phase, output] of Object.entries(logs)) {
            const base = phase === 'compile' ? plan.output : plan.application.directory;
            for (const item of parseGccDiagnostics(output)) {
                let file = path.resolve(base, item.file);
                if (!path.isAbsolute(item.file) && base !== plan.application.directory) {
                    const exists = await fs.stat(file).then(stat => stat.isFile(), () => false);
                    if (!exists) file = path.resolve(plan.application.directory, item.file);
                }
                const key = JSON.stringify([file, item.line, item.column, item.severity, item.message]);
                if (seen.has(key)) continue;
                seen.add(key);
                const position = new vscode.Position(item.line - 1, item.column - 1);
                const diagnostic = new vscode.Diagnostic(new vscode.Range(position, position.translate(0, 1)),
                    item.message, severity[item.severity]);
                diagnostic.source = 'HPM GCC';
                if (item.code) diagnostic.code = item.code;
                if (!grouped.has(file)) grouped.set(file, []);
                grouped.get(file).push(diagnostic);
            }
        }
        this.diagnosticFiles.set(plan.application.directory, grouped);
        const merged = new Map();
        for (const group of this.diagnosticFiles.values()) {
            for (const [file, entries] of group) {
                if (!merged.has(file)) merged.set(file, []);
                merged.get(file).push(...entries);
            }
        }
        this.problems.clear();
        this.problems.set([...merged].map(([file, entries]) => [vscode.Uri.file(file), entries]));
    }

    clangdOptions(settings) {
        return { source: settings.application?.directory, output: settings.output, compiler: this.environment?.compiler };
    }

    async suggestClangd(plan) {
        const options = this.clangdOptions(plan);
        const workspace = await this.sources.workspaceFor(options.source);
        if (!workspace || !vscode.extensions.getExtension('llvm-vs-code-extensions.vscode-clangd')) return;
        const key = JSON.stringify(options);
        if (this.lastClangdSuggestion === key) return;
        await planClangd({ workspace, ...options }).then(async changes => {
            if (!changes.length || this.lastClangdSuggestion === key) return;
            this.lastClangdSuggestion = key;
            const review = '预览配置';
            const answer = await vscode.window.showInformationMessage('同步当前 HPM 构建配置到 clangd？', review);
            if (answer === review) await this.perform(async () => {
                const result = await this.sources.configureClangd(options);
                if (result) void vscode.window.showInformationMessage('HPM助手 · ' + result);
            });
        }, () => {});
    }

    async historyWorkspace() {
        const settings = this.selection();
        const source = this.sourceProject(settings.application)?.app;
        const activeFile = vscode.window.activeTextEditor?.document.uri;
        const roots = this.workspaceRoots();
        const selected = source && await this.sources.workspaceFor(source);
        const active = activeFile?.scheme === 'file' && await this.sources.workspaceFor(activeFile.fsPath);
        const workspace = selected || active || (roots.length === 1 ? roots[0] : undefined);
        if (!workspace) throw new Error('请打开要查看变更历史的 HPM 工作区。');
        return workspace;
    }

    async showHistory() {
        const workspace = await this.historyWorkspace();
        this.post({ type: 'feature', feature: 'history', data: { workspace, entries: await this.sources.listHistory(workspace) } });
    }

    async chooseImage(settings, environment, browse) {
        if (browse) {
            const files = await vscode.window.showOpenDialog({
                canSelectMany: false, filters: { 'RISC-V ELF': ['elf'] }, defaultUri: settings.output ? vscode.Uri.file(settings.output) : undefined,
            });
            return files?.[0]?.fsPath;
        }
        if (!environment || !settings.output) throw new Error('请先选择构建配置，或手动选择 ELF。');
        return this.chooseFile(await findFirmware(await sdk.createBuildPlan(environment, settings)));
    }

    async liveTarget() {
        const session = this.runtimeSession;
        if (!session?.server.tclPort) throw new Error('请先在 HPM助手 中启动调试或 GDB Server。');
        session.opening ??= (async () => {
            const memory = await loadSoCMemory(session.environment.sdk, session.settings.board.soc);
            const target = await SbaTarget.open(session.server.tclPort, createMemoryPolicy(memory));
            if (session !== this.runtimeSession || session.closed) {
                target.close();
                throw new Error('GDB Server 会话已经结束。');
            }
            session.memory = memory;
            session.target = target;
            return target;
        })().catch(error => { session.opening = undefined; throw error; });
        return { session, target: await session.opening };
    }

    async getLiveCores() {
        if (!this.runtimeSession) return [];
        return (await this.liveTarget()).target.cores;
    }

    async liveFirmware(core = 0, source) {
        const { session, target } = await this.liveTarget();
        if (!target.cores.includes(core)) throw new Error('当前会话没有 Core ' + core + '。');
        if (!source) return session.pins.get(core);
        if (session.pins.has(core)) throw new Error('Core ' + core + ' 的 ELF 已锁定，请先结束当前会话。');
        session.pinning ??= new Set();
        if (session.pinning.has(core)) throw new Error('正在锁定该核心的 ELF。');
        session.pinning.add(core);
        let pin;
        try {
            pin = await this.pinLiveElf(source);
            if (session !== this.runtimeSession) throw new Error('GDB Server 会话已经结束。');
            session.pins.set(core, pin);
            this.liveChanges.fire();
            return pin;
        } catch (error) {
            await pin?.close();
            throw error;
        } finally {
            session.pinning.delete(core);
        }
    }

    async pinLiveElf(file) {
        return pinFirmware(file, path.join(this.context.globalStorageUri.fsPath, 'firmware-sessions'));
    }

    async getLiveAccess(core = 0) {
        if (!vscode.workspace.isTrusted) throw new Error('请先信任当前工作区，再访问调试目标。');
        const { session, target } = await this.liveTarget();
        if (!target.cores.includes(core)) throw new Error('当前会话没有 Core ' + core + '。');
        const pin = session.pins.get(core);
        const setting = vscode.workspace.getConfiguration('hpmAssistant.liveWatch', this.activeWorkspaceFolder()?.uri);
        const nonCacheable = setting.get('nonCacheableConfigured', false);
        session.policies ??= new Map();
        const previous = session.policies.get(core);
        if (!previous || pin !== previous.pin || nonCacheable !== previous.nonCacheable) {
            const sections = pin ? (await readHpmElf(pin.elf)).sections : [];
            if (session !== this.runtimeSession) throw new Error('GDB Server 会话已经结束。');
            const latest = session.policies.get(core);
            if (!latest || latest.pin !== pin || latest.nonCacheable !== nonCacheable) {
                target.setPolicy(core, createMemoryPolicy({ ...session.memory, sections, nonCacheable }));
                session.policies.set(core, { pin, nonCacheable });
            }
        }
        const { gdb, env, sdk: sdkPath } = session.environment;
        return { core, cores: target.cores, elfPath: pin?.elf, original: pin?.original, gdb, env,
            sdk: sdkPath, soc: session.settings.board.soc, device: session.settings.board.device,
            probe: () => target.probe(core),
            read: (address, length, options) => target.read(core, address, length, options),
            readMany: ranges => target.readMany(core, ranges),
            write: (address, bytes) => target.write(core, address, bytes),
            describe: (address, length, mode) => target.describe(core, address, length, mode),
            verify: () => target.verify(core, pin, core === 0 ? session.buildType : 'ram'),
        };
    }

    async developmentJob(action, message) {
        const settings = this.selection();
        const input = message?.input;
        const show = data => this.post({ type: 'feature', feature: action === 'connectProbe' ? 'inspectProbe' : action, data });
        if (action === 'clangd') {
            if (!vscode.workspace.isTrusted) throw new Error('请先信任当前工作区，再配置 clangd 查询编译器。');
            if (!settings.output || !this.environment?.compiler) throw new Error('请先选择完整的 HPM 构建配置。');
            return this.sources.configureClangd(this.clangdOptions(settings));
        }
        if (action === 'restoreHistory') {
            const result = await this.sources.restoreHistory(await this.historyWorkspace(), message?.field);
            await this.showHistory();
            return result;
        }
        if (action === 'inspectProbe' || action === 'connectProbe') {
            if (!this.environment || !settings.board) throw new Error('请先选择 SDK 环境和开发板。');
            const connect = action === 'connectProbe';
            if (connect && !vscode.workspace.isTrusted) throw new Error('请先信任当前工作区，再连接调试目标。');
            if (connect && this.server) throw new Error('DAPLink 正由 GDB Server 使用，请先停止服务。');
            const result = await inspection.inspectProbe(this.environment, settings.board, {
                ...this.openOcdOptions(), connect, buildType: settings.buildType,
            });
            show(result);
            if (result.output) this.write('\n' + result.output.trim() + '\n');
            return;
        }
        if (action === 'firmwareReport' || action === 'faultReport') {
            const elf = await this.chooseImage(settings, this.environment, String(message?.field) === 'browse');
            if (!elf) return;
            if (action === 'firmwareReport') show(await inspection.analyzeFirmware(this.environment, { elf }));
            else {
                const registers = Object.fromEntries(['mcause', 'mepc', 'mtval'].map(key =>
                    [key, typeof input?.[key] === 'string' ? input[key].slice(0, 32) : '']));
                show(await inspection.analyzeFault(this.environment ?? {}, { elf, ...registers }));
            }
            return;
        }
        if (action === 'tasks') {
            const access = await this.getLiveAccess();
            if (!access.elfPath) throw new Error('请先为 Core 0 锁定 ELF。');
            const layout = await runtime.resolveTasks(access, access.elfPath);
            show(await runtime.readTasks(access.read, layout, access.readMany));
        }
    }

    async saveDirtyWorkspaceFiles(plan) {
        const canonical = async file => {
            try { return await realpathNative(file); }
            catch { return path.resolve(file); }
        };
        const rawRoots = [
            plan.application.directory,
            plan.board.searchPath ? path.dirname(plan.board.yaml) : undefined,
            await this.sources.workspaceFor(plan.application.directory),
        ].filter(Boolean);
        const roots = new Set(await Promise.all(rawRoots.map(canonical)));
        const isInside = (root, target) => {
            const relative = path.relative(root, target);
            return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
        };
        const dirty = [];
        for (const document of vscode.workspace.textDocuments) {
            if (!document.isDirty || document.uri.scheme !== 'file') continue;
            const target = await canonical(document.uri.fsPath);
            if ([...roots].some(root => isInside(root, target))) dirty.push(document);
        }
        for (const document of dirty) {
            if (!(await document.save()) || document.isDirty) {
                throw new Error('请先保存已修改的文件，再执行编译：' + document.uri.fsPath);
            }
        }
    }

    async runJob(action, message) {
        if (['inspectProbe', 'connectProbe', 'firmwareReport', 'faultReport', 'tasks', 'clangd', 'restoreHistory'].includes(action)) {
            return this.developmentJob(action, message);
        }
        if (action === 'stopServer') {
            await this.stopServer();
            return 'GDB Server 已停止。';
        }
        if (!vscode.workspace.isTrusted) throw new Error('请先信任当前 VS Code 工作区，再运行 SDK 工具。');
        const settings = this.selection();
        if (!this.environment || !settings.board) throw new Error('请先选择 SDK 环境和开发板。');
        if (['server', 'flash', 'debug'].includes(action) && this.server) {
            throw new Error('DAPLink 正由 GDB Server 使用，请先停止服务。');
        }
        if (action === 'server') {
            const command = await this.openOcd(settings.board, 'server', settings.buildType);
            const candidates = settings.output ? await sdk.createBuildPlan(this.environment, settings).then(findFirmware).catch(() => []) : [];
            const pin = candidates.length === 1 ? await this.pinLiveElf(candidates[0]) : undefined;
            try {
                const server = await this.startServer(command, settings, pin);
                return 'GDB Server 已启动，127.0.0.1:' + server.port + '。';
            } catch (error) {
                await pin?.close();
                throw error;
            }
        }
        if (!settings.output) throw new Error(settings.problem || '请选择应用、构建类型及输出目录。');
        const plan = await sdk.createBuildPlan(this.environment, settings);
        const flash = plan.buildType.startsWith('flash_');
        if (action === 'flash' && !flash) {
            throw new Error('烧录需要选择 Flash 构建类型。');
        }
        if (['localize', 'unlocalize'].includes(action)) return this.localize(action, plan);
        if (action === 'generate' || action === 'compile') {
            await this.saveDirtyWorkspaceFiles(plan);
            const logs = { configure: '', compile: '' };
            try {
                await this.configure(plan, chunk => { logs.configure = (logs.configure + chunk).slice(-2_000_000); });
                if (action === 'compile') {
                    await this.run(plan.compile, chunk => { logs.compile = (logs.compile + chunk).slice(-4_000_000); });
                }
            } finally {
                await this.publishDiagnostics(plan, logs);
            }
            void this.suggestClangd(plan).catch(error => this.report(error));
            if (action === 'generate') return '工程已生成。';
            return '编译完成。';
        }

        const elf = await this.chooseFile(await findFirmware(plan));
        if (!elf) return undefined;
        if (action === 'flash') {
            return await this.flash(plan, elf) ? '烧录及校验完成。' : '已取消烧录。';
        }
        if (!flash && plan.buildType !== 'ram') throw new Error('请为调试选择 RAM 或 Flash 构建类型。');
        if (!this.environment.gdb) throw new Error('未找到 RISC‑V GDB，请在 SDK 高级设置中指定。');
        if (!vscode.extensions.getExtension('ms-vscode.cpptools')) {
            throw new Error('请安装 Microsoft C/C++ 扩展，VS Code 使用它连接 RISC‑V GDB。');
        }
        const pin = await this.pinLiveElf(elf);
        let debugCommand;
        let server;
        try {
            debugCommand = await this.openOcd(plan.board, 'debug', plan.buildType, pin.elf);
            server = await this.startServer(debugCommand, settings, pin);
        } catch (error) {
            await pin.close();
            throw error;
        }
        const debugConfig = hardware.createDebugConfiguration(this.environment, debugCommand, {
            cwd: plan.application.directory, buildType: plan.buildType,
        });
        if (this.server !== server) throw new Error('GDB Server 已退出，请查看构建日志。');
        this.debugId = randomUUID();
        debugConfig.hpmAssistantSession = this.debugId;
        try {
            const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(plan.application.directory));
            if (!(await vscode.debug.startDebugging(folder, debugConfig)) || this.server !== server || this.stoppingServer) {
                throw new Error('VS Code 未能启动调试，请查看 GDB Server 日志。');
            }
        } catch (error) {
            await this.stopServer(false);
            throw error;
        }
        return '已发起 GDB 调试，请在运行和调试面板查看。';
    }

    async localize(action, plan) {
        const cmake = path.join(plan.application.directory, 'CMakeLists.txt');
        if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' &&
            path.relative(document.uri.fsPath, cmake) === '')) {
            throw new Error('请先保存 CMakeLists.txt。');
        }
        const restoring = action === 'unlocalize';
        const label = restoring ? '还原 SDK' : '本地化 SDK';
        const answer = await vscode.window.showWarningMessage('确认' + label + '？', {
            modal: true, detail: 'HPM SDK 工具将更新应用目录和 CMakeLists.txt。\n' + plan.application.directory,
        }, label);
        if (answer !== label) return undefined;
        await this.configure(plan);
        await this.run({ ...plan.compile, args: [...plan.compile.args, '--target', restoring ? 'unlocalize_sdk' : 'localize_sdk'] });
        return label + '命令执行完成，请查看日志。';
    }

    async auxiliary(action) {
        if (['openSerialTerminal', 'openSignals', 'openLiveWatch', 'openPeripheralRegisters',
            'openRtosViewer', 'openMemoryViewer'].includes(action)) {
            await vscode.commands.executeCommand('hpmAssistant.' + action);
            return;
        }
        if (action === 'history') {
            await this.showHistory();
            return;
        }
        if (action === 'previewSources' || action === 'chooseSourceProject') {
            const source = this.sourceProject(this.selection().application);
            const result = await this.sources.configureSources(action === 'previewSources' ? source?.app : undefined);
            if (result?.created) await this.refresh();
            return;
        }
        if (action === 'showLog') this.output.show(true);
        if (action === 'clearLog') {
            this.log = '';
            this.output.clear();
            this.post({ type: 'replaceLog', chunk: '' });
        }
        if (action === 'exportLog') {
            const uri = await vscode.window.showSaveDialog({ filters: { 'Text log': ['log', 'txt'] } });
            if (uri) await vscode.workspace.fs.writeFile(uri, Buffer.from(this.log, 'utf8'));
        }
        if (action === 'guide') {
            const guide = vscode.Uri.joinPath(this.context.extensionUri, 'README.md');
            await vscode.commands.executeCommand('markdown.showPreview', guide);
        }
        const settings = this.selection();
        const docs = { sdkDoc: this.environment?.doc, boardDoc: settings.board?.doc, appDoc: settings.application?.doc };
        if (Object.hasOwn(docs, action) && docs[action]) {
            const uri = vscode.Uri.file(docs[action]);
            if (/\.html?$/i.test(uri.fsPath)) await vscode.env.openExternal(uri);
            else await vscode.commands.executeCommand('vscode.open', uri);
        }
        if (action === 'openOutput' || action === 'terminal') {
            const target = settings.output;
            if (!target) throw new Error('请选择构建输出目录。');
            let exists = false;
            try {
                exists = (await fs.stat(target)).isDirectory();
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
            if (action === 'openOutput') {
                if (!exists) throw new Error('构建输出目录尚未生成。');
                await vscode.env.openExternal(vscode.Uri.file(target));
            } else if (this.environment) {
                const cwd = exists ? target : settings.application.directory;
                vscode.window.createTerminal({ name: 'HPM SDK', cwd, env: this.environment.env }).show();
            }
        }
        if (action === 'segger' || action === 'iar') {
            if (!settings.output) throw new Error('请先选择构建配置。');
            const file = await this.chooseFile(await findIdeFiles(settings.output, action));
            if (file && !(await vscode.env.openExternal(vscode.Uri.file(file)))) {
                throw new Error('系统无法打开 IDE 工程，请检查对应 IDE 和文件关联。');
            }
        }
    }
}

module.exports = { registerProjectTools, commandId };
