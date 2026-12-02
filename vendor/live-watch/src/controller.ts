import * as vscode from 'vscode';
import path from 'node:path';
import { statSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import {
    DEFAULT_POLL_INTERVAL,
    LiveMemoryAccess,
    LiveWatchFirmwareInfo,
    LiveWatchService,
    POLL_INTERVALS,
    ServiceEvent,
} from './service/liveWatchService';
import { DisplayFormat, ViewRow } from './model/watchNode';

const viewId = 'hpmAssistant.liveWatch';
const viewContainerId = 'workbench.view.extension.hpm-assistant';
const configuration = 'hpmAssistant.liveWatch';
const firmwareExtensions = /\.(?:elf|axf|out)$/i;

export interface LiveWatchWorkbench {
    language: string;
    folder?: vscode.WorkspaceFolder;
    ensureEnvironment?(): Promise<void>;
    liveWatchEnvironment(core: number): {
        gdb?: string;
        compiler?: string;
        env?: NodeJS.ProcessEnv;
        managed?: boolean;
        elfPath?: string;
    };
    liveAccess(core: number): Promise<LiveMemoryAccess>;
    liveCores(): Promise<number[]>;
    liveFirmware(core: number, source: string): Promise<unknown>;
    graphStart(): Promise<unknown> | unknown;
    graphSample(sample: { time: number; latencyMs: number; values: [string, number][] }): void;
    graphStop(): void;
    output: { appendLine(message: string): void };
}

function executable(value: unknown): value is string {
    if (typeof value !== 'string' || !value) return false;
    try { return statSync(value).isFile(); } catch { return false; }
}

export class LiveWatchController implements vscode.WebviewViewProvider, vscode.Disposable {
    private readonly service: LiveWatchService;
    private view?: vscode.WebviewView;
    private ready = false;
    private pending = true;
    private sidebarExpanded = false;
    private sequence = 0;
    private awaiting?: number;
    private last?: { rows: Map<string, ViewRow>; ids: string[] };
    private viewTimer?: ReturnType<typeof setImmediate>;
    private notices = '';
    private actions: Promise<void> = Promise.resolve();
    private dialogFirmware?: string;
    private disconnected = false;
    private optionsRevision = 0;
    private core = 0;
    private cores: number[] = [];
    private readonly disposables: vscode.Disposable[];

    constructor(private readonly context: vscode.ExtensionContext, private readonly workbench: LiveWatchWorkbench) {
        this.service = new LiveWatchService(context, {
            access: async () => {
                const core = this.core;
                this.cores = await this.workbench.liveCores();
                return this.workbench.liveAccess(core);
            },
            firmware: () => this.firmware(),
            graph: sample => this.workbench.graphSample(sample),
        });
        this.service.onEvent(event => this.onEvent(event));
        this.disposables = [
            vscode.window.registerWebviewViewProvider(viewId, this),
        ];
    }

    async open(): Promise<void> {
        if (await this.revealView()) return;
        const commands = await vscode.commands.getCommands(true);
        if (commands.includes(viewContainerId)) {
            await vscode.commands.executeCommand(viewContainerId);
            if (await this.revealView()) return;
        }
        const reload = this.label('重新加载窗口', 'Reload Window');
        const choice = await vscode.window.showInformationMessage(
            this.label('VS Code 尚未注册实时变量视图。重新加载当前窗口后即可使用。', 'VS Code has not registered the Live Variables view. Reload this window to finish loading it.'),
            reload,
        );
        if (choice === reload) await vscode.commands.executeCommand('workbench.action.reloadWindow');
    }

    private async revealView(): Promise<boolean> {
        if (this.view) {
            this.view.show(false);
            return true;
        }
        const commands = await vscode.commands.getCommands(true);
        const reveal = [viewId + '.focus', viewId + '.open'].find(command => commands.includes(command));
        if (!reveal) return false;
        try {
            await vscode.commands.executeCommand(reveal);
            return true;
        } catch (error) {
            if ((await vscode.commands.getCommands(true)).includes(reveal)) throw error;
            return false;
        }
    }

    updateProject(): void {
        this.optionsRevision++;
        if (this.workbench.liveWatchEnvironment(this.core).managed) return;
        this.dialogFirmware = undefined;
        if (!this.disconnected) this.service.reconnect();
        if (this.view?.visible) void this.service.refreshSymbols(false).catch(error => this.report(error));
    }

    updateServer(): void {
        this.optionsRevision++;
        this.core = 0;
        this.cores = [];
        this.stopGraph();
        if (this.disconnected) return;
        this.service.reconnect();
    }

    stopGraph(): void {
        this.service.clearGraph();
        this.workbench.graphStop();
    }

    resolveWebviewView(view: vscode.WebviewView): void {
        this.view = view;
        this.ready = false;
        this.last = undefined;
        this.awaiting = undefined;
        const assets = vscode.Uri.joinPath(this.context.extensionUri, 'media');
        const uri = (name: string) => view.webview.asWebviewUri(vscode.Uri.joinPath(assets, name));
        view.webview.options = { enableScripts: true, localResourceRoots: [assets] };
        view.title = this.label('实时变量查看', 'Live Variables');
        const rates = POLL_INTERVALS.map(interval => interval === 0
            ? '<option value="0" id="poll-unlimited"></option>'
            : `<option value="${interval}" title="${interval} ms"${interval === DEFAULT_POLL_INTERVAL ? ' selected' : ''}>${Number((1000 / interval).toFixed(1))} Hz</option>`).join('');
        const nonce = randomBytes(24).toString('base64');
        view.webview.html = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${uri('live-watch.css')}"></head>
<body><header>
<div class="connection-row">
<div class="status" id="status" role="status"><span class="dot"></span><strong id="state"></strong><span id="endpoint"></span></div>
<button id="sidebar-size" type="button" aria-pressed="false" hidden></button>
</div>
<div class="actions"><button id="connect"></button><button id="pause"></button><select id="poll-rate">${rates}</select><select id="core" aria-label="Core"></select><button id="options"><span id="options-text"></span></button></div>
<div class="actions"><button id="verify"></button><button id="stop-graph" hidden></button></div>
<div id="sampling"></div>
<div id="firmware"></div><p id="notice" role="status" hidden></p>
</header>
<div class="watch-table" tabindex="0"><table>
<thead><tr><th id="label-name"></th><th id="label-value"></th><th id="label-address"></th><th id="label-type"></th></tr></thead>
<tbody id="rows"></tbody>
<tfoot><tr><td colspan="4"><form id="add">
<input id="name" autocomplete="off" maxlength="240" required><button id="submit" type="submit"></button>
</form></td></tr></tfoot>
</table></div>
<div id="menu" hidden></div>
<script nonce="${nonce}" src="${uri('live-watch.js')}"></script></body></html>`;
        const subscription = view.webview.onDidReceiveMessage(message => this.receive(message));
        view.onDidChangeVisibility(() => {
            if (view !== this.view) return;
            this.service.setVisible(view.visible);
            if (view.visible) { this.awaiting = undefined; this.last = undefined; this.refresh(); }
        });
        view.onDidDispose(() => {
            subscription.dispose();
            if (view !== this.view) return;
            this.view = undefined;
            this.ready = false;
            this.service.setVisible(false);
        });
        this.service.setVisible(view.visible);
        if (!this.disconnected) void this.service.tryConnect();
        if (this.service.getConnectionState() !== 'connected') void this.service.refreshSymbols(false).catch(error => this.report(error));
    }

    refresh(): void {
        this.pending = true;
        if (this.view) {
            const title = this.label('实时变量查看', 'Live Variables');
            if (this.view.title !== title) this.view.title = title;
        }
        if (!this.view?.visible || !this.ready || this.awaiting !== undefined || this.viewTimer) return;
        this.viewTimer = setImmediate(() => {
            this.viewTimer = undefined;
            this.flush();
        });
    }

    private flush(): void {
        if (!this.view?.visible || !this.ready || this.awaiting !== undefined || !this.pending) return;
        this.pending = false;
        const previous = this.last;
        const ids: string[] = [];
        const current = new Map<string, ViewRow>();
        const changed: ViewRow[] = [];
        for (const row of this.service.getRows()) {
            const existing = previous?.rows.get(row.id);
            ids.push(row.id); current.set(row.id, row);
            if (!existing || existing.value !== row.value || existing.address !== row.address ||
                existing.expanded !== row.expanded || existing.typeName !== row.typeName ||
                existing.displayFormat !== row.displayFormat || existing.hasChildren !== row.hasChildren ||
                existing.name !== row.name || existing.depth !== row.depth || existing.error !== row.error ||
                existing.writable !== row.writable || existing.coherent !== row.coherent ||
                existing.graphable !== row.graphable || existing.graph !== row.graph) changed.push(row);
        }
        const order = !previous || ids.length !== previous.ids.length || ids.some((id, index) => id !== previous.ids[index]) ? ids : undefined;
        this.last = { rows: current, ids };
        const id = this.awaiting = ++this.sequence;
        void this.view.webview.postMessage({
            type: 'frame', id, changed, order, language: this.workbench.language, notice: this.notices,
            sidebarExpanded: this.sidebarExpanded,
            pollInterval: this.service.getPollInterval(),
            paused: this.service.isPaused(), state: this.service.getConnectionState(), endpoint: this.service.getEndpoint(),
            firmware: this.service.getElfPath(),
            core: this.core, cores: this.cores, stats: this.service.stats(), graph: this.service.hasGraph(),
        }).then(sent => {
            if (!sent && this.awaiting === id) { this.awaiting = undefined; this.last = undefined; }
        });
    }

    private receive(message: any): void {
        if (!message || typeof message.type !== 'string') return;
        if (message.type === 'ack') {
            if (message.id === this.awaiting) { this.awaiting = undefined; if (this.pending) this.refresh(); }
            return;
        }
        if (message.type === 'ready') {
            this.ready = true; this.awaiting = undefined; this.last = undefined; this.refresh(); return;
        }
        this.actions = this.actions.then(async () => {
            this.notices = '';
            const id = typeof message.id === 'string' ? message.id : '';
            switch (message.type) {
                case 'add': if (typeof message.name === 'string') await this.service.addWatch(message.name); break;
                case 'remove':
                    this.service.removeWatch(id);
                    if (!this.service.hasGraph()) this.workbench.graphStop();
                    break;
                case 'expand': this.service.toggleExpand(id); break;
                case 'format':
                    if (Object.values(DisplayFormat).includes(message.value)) this.service.setDisplayFormat(id, message.value);
                    break;
                case 'write':
                    if (typeof message.value === 'string' && message.value.length <= 120) await this.service.writeValue(id, message.value);
                    break;
                case 'pause': this.service.togglePause(); break;
                case 'verify':
                    this.notices = this.label('正在校验板上固件，完成后可编辑已确认的 RAM。', 'Verifying the target firmware…');
                    this.refresh();
                    await this.service.verifyFirmware();
                    this.notices = this.label('固件已与锁定的 ELF 匹配。', 'The target firmware matches the locked ELF.');
                    break;
                case 'core':
                    if (this.cores.includes(message.value) && this.core !== message.value) {
                        this.core = message.value;
                        this.optionsRevision++;
                        this.stopGraph();
                        this.service.reconnect();
                    }
                    break;
                case 'graph':
                    if (this.service.toggleGraph(id)) {
                        try { await this.workbench.graphStart(); }
                        catch (error) { this.service.toggleGraph(id); throw error; }
                    } else if (!this.service.hasGraph()) this.workbench.graphStop();
                    break;
                case 'stopGraph': this.stopGraph(); break;
                case 'pollInterval': this.service.setPollInterval(message.value); break;
                case 'toggleSidebar': {
                    const expanded = !this.sidebarExpanded;
                    await vscode.commands.executeCommand('setContext', 'hpmAssistant.liveWatchExpanded', expanded);
                    this.sidebarExpanded = expanded;
                    break;
                }
                case 'connect':
                    this.disconnected = this.service.getConnectionState() === 'connected';
                    this.service.setAutoConnect(!this.disconnected);
                    if (this.disconnected) this.stopGraph();
                    else await this.service.tryConnect(false);
                    break;
                case 'options': await this.options(); break;
            }
        }).catch(error => this.report(error)).finally(() => this.refresh());
    }

    private label(zh: string, en: string): string { return this.workbench.language === 'en' ? en : zh; }

    private async options(): Promise<void> {
        const pick = await vscode.window.showQuickPick([
            { id: 'elf', label: this.label('选择 ELF 固件…', 'Choose ELF firmware…') },
            { id: 'refresh', label: this.label('重新读取符号', 'Reload symbols') },
            { id: 'clear', label: this.label('清空变量列表', 'Clear variables') },
            { id: 'settings', label: this.label('连接与工具设置', 'Connection and tool settings') },
        ]);
        if (pick?.id === 'elf') {
            const file = await vscode.window.showOpenDialog({ filters: { ELF: ['elf', 'axf', 'out'] }, canSelectMany: false });
            if (file?.[0]) {
                if (this.workbench.liveWatchEnvironment(this.core).managed) {
                    await this.workbench.liveFirmware(this.core, file[0].fsPath);
                    this.service.reconnect();
                } else {
                    this.dialogFirmware = file[0].fsPath;
                    await this.service.refreshSymbols();
                }
            }
        } else if (pick?.id === 'refresh') await this.service.refreshSymbols();
        else if (pick?.id === 'clear') { this.stopGraph(); await this.service.clearWatches(); }
        else if (pick?.id === 'settings') await vscode.commands.executeCommand('workbench.action.openSettings', configuration);
    }

    private report(error: unknown): void {
        this.notices = error instanceof Error ? error.message : String(error);
        this.workbench.output.appendLine(this.notices);
        this.refresh();
    }

    private onEvent(event: ServiceEvent): void {
        if (event.message) this.notices = event.message;
        else if (event.connectionState === 'connected') this.notices = '';
        this.refresh();
    }

    private async firmware(): Promise<LiveWatchFirmwareInfo> {
        const bound = this.workbench.liveWatchEnvironment(this.core);
        if (bound.managed) return {
            path: bound.elfPath || '',
            gdb: bound.gdb || 'riscv32-unknown-elf-gdb',
            env: bound.env,
            message: bound.elfPath ? undefined : this.label('请在「选项」为当前核心锁定 ELF。', 'Choose an ELF to lock for the selected core.'),
        };
        await this.workbench.ensureEnvironment?.();
        const config = vscode.workspace.getConfiguration(configuration, this.workbench.folder?.uri);
        const folder = this.workbench.folder ?? vscode.workspace.workspaceFolders?.[0];
        const base = folder?.uri.fsPath;
        const revision = this.optionsRevision;
        const expand = (file: unknown, root = base) => {
            if (typeof file !== 'string' || !file.trim()) return undefined;
            let name = file.replace(/\$\{workspaceFolder\}/g, () => root ?? '');
            if (name.includes('${')) return undefined;
            if (!path.isAbsolute(name)) name = root ? path.resolve(root, name) : name;
            return name;
        };
        const wb = this.workbench.liveWatchEnvironment(this.core);
        const compiler = wb.compiler;
        const adjacent = compiler && path.join(
            path.dirname(compiler),
            path.basename(compiler).replace(/(?:gcc|g\+\+|clang|clang\+\+|zcc|z\+\+)(\.exe)?$/i, (match, ext = '') =>
                /^z/i.test(match) ? `riscv32-unknown-elf-gdb${ext}` : `gdb${ext}`),
        );
        const expandGdb = (value: unknown, root?: string) => typeof value === 'string' && /^[\w.-]+$/.test(value) ? value : expand(value, root);
        const configuredGdb = expandGdb(config.get('gdbPath'));
        const defaultGdb = process.platform === 'win32' ? 'riscv32-unknown-elf-gdb.exe' : 'riscv32-unknown-elf-gdb';
        const gdb = configuredGdb || wb.gdb ||
            (adjacent && adjacent !== compiler && executable(adjacent) ? adjacent : defaultGdb);
        const env = wb.env;

        const withRegions = async (elfPath: string, message?: string): Promise<LiveWatchFirmwareInfo> => {
            if (!elfPath) return { path: '', gdb, env, message };
            return { path: elfPath, gdb, env, message };
        };

        const selected = this.dialogFirmware || expand(config.get('elfPath')) || wb.elfPath;
        if (selected) {
            return executable(selected) && firmwareExtensions.test(selected)
                ? withRegions(selected)
                : { path: '', gdb, env, message: 'Selected ELF firmware was not found.' };
        }
        if (!folder) return { path: '', gdb, env, message: 'No ELF firmware found. Choose a firmware file.' };
        const launches = vscode.workspace.getConfiguration('launch', folder.uri).get<vscode.DebugConfiguration[]>('configurations', []);
        const launchFiles = new Set(launches.map(item => expand(item.executable ?? item.program))
            .filter((file): file is string => executable(file) && firmwareExtensions.test(file)));
        if (launchFiles.size === 1) return withRegions([...launchFiles][0]);
        const pattern = '**/{build,Debug,Release,Objects,bin,out,output,cmake-build-*,*ram*,*flash*}/**/*.{elf,axf,out}';
        const files = launchFiles.size > 1 ? [] : await vscode.workspace.findFiles(new vscode.RelativePattern(folder, pattern), '**/{.git,node_modules}/**', 3);
        if (revision !== this.optionsRevision) return this.firmware();
        return files.length === 1 ? withRegions(files[0].fsPath) : {
            path: '', gdb, env, message: files.length > 1 || launchFiles.size > 1 ?
                'Multiple ELF firmware files found. Choose the active firmware.' : 'No ELF firmware found. Choose a firmware file.',
        };
    }

    dispose(): void {
        if (this.viewTimer) clearImmediate(this.viewTimer);
        this.view = undefined;
        this.service.dispose();
        for (const disposable of this.disposables) disposable.dispose();
    }
}
