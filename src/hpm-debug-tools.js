'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseSvd, readRegister, parseMemoryAddress, parseMemoryBytes, formatMemory } = require('./hpm-debug-data');
const { resolveTasks, readTasks } = require('./hpm-runtime');

const tools = {
    registers: ['hpmAssistant.openPeripheralRegisters', '外设寄存器'],
    rtos: ['hpmAssistant.openRtosViewer', 'FreeRTOS 任务'],
    memory: ['hpmAssistant.openMemoryViewer', '内存查看器'],
};

class DebugTools {
    constructor(context, source) {
        this.context = context;
        this.source = source;
        this.core = 0;
        this.cores = [];
        this.generation = 0;
        this.interval = 0;
    }

    async open(page) {
        this.setPage(page);
        if (this.panel) {
            this.panel.reveal();
            await this.refreshContext();
            return;
        }
        const media = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'debug-tools');
        const panel = this.panel = vscode.window.createWebviewPanel('hpmAssistant.debugTools',
            'HPM助手 · ' + tools[page][1], vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] });
        panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'activity.svg');
        const messages = panel.webview.onDidReceiveMessage(message => void this.receive(message).catch(error => this.report(error)));
        const visibility = panel.onDidChangeViewState(() => {
            if (panel.visible) this.scheduleTasks();
            else this.cancelTimer();
        });
        panel.onDidDispose(() => {
            messages.dispose();
            visibility.dispose();
            this.panel = undefined;
            this.ready = false;
            this.interval = 0;
            this.generation++;
            this.cancelTimer();
        });
        try {
            const template = await fs.readFile(vscode.Uri.joinPath(media, 'index.html').fsPath, 'utf8');
            const assets = file => panel.webview.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
            const tokens = { CSP: panel.webview.cspSource, NONCE: randomUUID(), SCRIPT: assets('app.js'), STYLE: assets('style.css') };
            if (this.panel === panel) panel.webview.html = template.replace(/@@(CSP|NONCE|SCRIPT|STYLE)@@/g, (_, key) => tokens[key]);
        } catch (error) {
            panel.dispose();
            throw error;
        }
    }

    dispose() { this.panel?.dispose(); }

    post(type, data) {
        if (this.ready && this.panel) void this.panel.webview.postMessage({ type, data });
    }

    report(error) {
        this.post('message', { error: true, text: error instanceof Error ? error.message : String(error) });
    }

    setPage(page) {
        if (!Object.hasOwn(tools, page) || this.page === page) return;
        this.page = page;
        this.generation++;
        this.cancelTimer();
        if (this.panel) this.panel.title = 'HPM助手 · ' + tools[page][1];
        this.state();
    }

    state() {
        this.post('context', { page: this.page, cores: this.cores, core: this.core, interval: this.interval,
            soc: this.access?.soc, firmware: this.access?.original, probe: this.probe });
    }

    async refreshContext() {
        if (!this.panel) return;
        const generation = ++this.generation;
        this.cancelTimer();
        this.access = undefined;
        this.probe = undefined;
        this.layout = undefined;
        this.post('clear');
        this.state();
        try {
            const cores = await this.source.getCores();
            if (generation !== this.generation) return;
            this.cores = cores;
            if (!cores.includes(this.core)) this.core = cores[0] ?? 0;
            if (!cores.length) return;
            const access = await this.source.getAccess(this.core);
            const probe = await access.probe();
            if (generation !== this.generation) return;
            this.access = access;
            this.probe = probe;
            this.post('message', { text: '' });
        } catch (error) {
            if (generation === this.generation) this.report(error);
        } finally {
            if (generation === this.generation) {
                this.state();
                this.scheduleTasks();
            }
        }
    }

    async requireAccess() {
        if (!this.cores.includes(this.core)) throw new Error('请先在 HPM助手 启动调试或 GDB Server。');
        return this.source.getAccess(this.core);
    }

    async loadSvd() {
        const [uri] = await vscode.window.showOpenDialog({ canSelectMany: false, filters: { 'CMSIS-SVD': ['svd', 'xml'] } }) ?? [];
        if (!uri) return;
        const entry = await fs.stat(uri.fsPath);
        if (!entry.isFile() || entry.size > 8 * 1024 * 1024) throw new Error('SVD 必须是小于 8 MiB 的本地文件。');
        const device = parseSvd(await fs.readFile(uri.fsPath, 'utf8'));
        if (!device.groups.length) throw new Error('此 SVD 没有支持的 8、16 或 32 位寄存器。');
        this.svd = device;
        this.post('svd', { name: device.name, file: path.basename(uri.fsPath), groups: device.groups.map(group => group.name) });
        this.showRegisters(0);
    }

    showRegisters(index) {
        const group = Number.isInteger(index) && this.svd?.groups[index];
        if (!group) return;
        this.registerGroup = index;
        this.post('registers', group.registers.map(({ name, address, width, access, sideEffect }) =>
            ({ name, address, width, access, sideEffect })));
    }

    async register(index) {
        const group = this.svd?.groups[this.registerGroup];
        const register = Number.isInteger(index) && group?.registers[index];
        if (!register) return;
        const generation = this.generation;
        const access = await this.requireAccess();
        const device = this.svd.name.toUpperCase();
        const variants = [access.soc, /^[Hh][Pp][Mm][\dA-Za-z]{4}/.exec(access.device ?? '')?.[0]]
            .filter(Boolean).map(name => name.toUpperCase());
        if (variants.every(name => !device.includes(name))) {
            throw new Error('SVD 目标 ' + this.svd.name + ' 与当前 SoC ' + access.soc + ' 不匹配。');
        }
        let confirmed = false;
        if (register.sideEffect) {
            const answer = await vscode.window.showWarningMessage(
                '读取 ' + register.name + ' 会产生硬件副作用（' + register.sideEffect + '）。', { modal: true }, '读取一次');
            if (answer !== '读取一次') return;
            confirmed = true;
        }
        if (generation !== this.generation) return;
        const result = await readRegister(access, register, confirmed);
        if (generation === this.generation) this.post('register', { name: register.name, ...result });
    }

    async memory(input, write) {
        const generation = this.generation;
        const address = parseMemoryAddress(input.address);
        const length = Number(input.length);
        if (!Number.isInteger(length) || length < 1 || length > 1024) throw new Error('读取长度须为 1 至 1024 字节。');
        const access = await this.requireAccess();
        const description = access.describe(address, length);
        let written;
        if (write) {
            const bytes = parseMemoryBytes(input.bytes);
            access.describe(address, bytes.length, 'write');
            const answer = await vscode.window.showWarningMessage(
                '向 Core ' + access.core + ' 的 0x' + address.toString(16) + ' 写入 ' + bytes.length + ' 字节？',
                { modal: true }, '写入 RAM');
            if (answer !== '写入 RAM' || generation !== this.generation) return;
            await access.write(address, bytes);
            written = bytes.length;
        }
        const bytes = await access.read(address, length);
        if (generation !== this.generation) return;
        this.post('memory', { rows: formatMemory(address, bytes), coherent: description.coherent, written });
    }

    scheduleTasks() {
        if (!this.panel?.visible || this.page !== 'rtos' || !this.interval || !this.access?.elfPath || this.timer || this.reading) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.tasks().catch(error => this.report(error));
        }, this.interval);
    }

    cancelTimer() {
        clearTimeout(this.timer);
        this.timer = undefined;
    }

    async tasks() {
        if (this.reading) return;
        this.reading = true;
        this.cancelTimer();
        const generation = this.generation;
        try {
            const access = await this.requireAccess();
            if (!access.elfPath) throw new Error('请先在实时变量侧栏为所选核心锁定含 FreeRTOS 调试信息的 ELF。');
            if (this.layout?.elf !== access.elfPath) this.layout = { elf: access.elfPath, data: await resolveTasks(access, access.elfPath) };
            const result = await readTasks(access.read, this.layout.data, access.readMany);
            if (generation === this.generation) this.post('tasks', { result, time: Date.now() });
        } catch (error) {
            if (generation === this.generation) {
                this.post('tasks', { error: error.message });
                throw error;
            }
        } finally {
            this.reading = false;
            this.scheduleTasks();
        }
    }

    async receive(input) {
        if (!input || typeof input.action !== 'string') return;
        if (input.action === 'ready') {
            this.ready = true;
            this.state();
            await this.refreshContext();
            return;
        }
        if (input.action === 'page' && Object.hasOwn(tools, input.page)) {
            this.setPage(input.page);
            this.scheduleTasks();
            return;
        }
        if (input.action === 'core' && this.cores.includes(input.value)) {
            this.core = input.value;
            await this.refreshContext();
            return;
        }
        if (input.action === 'interval' && [0, 500, 1000, 2000, 5000].includes(input.value)) {
            this.interval = input.value;
            this.cancelTimer();
            this.scheduleTasks();
            return;
        }
        if (input.action === 'verify') {
            const access = await this.requireAccess();
            this.post('message', { text: '正在验证当前核心的板上固件。' });
            await access.verify();
            this.probe = await access.probe();
            this.state();
            this.post('message', { text: '板上固件已和锁定的 ELF 匹配。' });
            return;
        }
        if (input.action === 'loadSvd') await this.loadSvd();
        if (input.action === 'registerGroup') this.showRegisters(input.value);
        if (input.action === 'readRegister') await this.register(input.value);
        if (input.action === 'tasks') await this.tasks();
        if (input.action === 'readMemory' || input.action === 'writeMemory') await this.memory(input, input.action === 'writeMemory');
    }
}

function registerDebugTools(context, source) {
    const panel = new DebugTools(context, source);
    context.subscriptions.push(panel, source.onSessionChange(() => void panel.refreshContext()),
        ...Object.entries(tools).map(([page, [command]]) => vscode.commands.registerCommand(command, async () => {
            try { await panel.open(page); }
            catch (error) { void vscode.window.showErrorMessage('HPM助手 · ' + error.message); }
        })));
}

module.exports = { registerDebugTools };
