'use strict';

const vscode = acquireVsCodeApi();
const get = id => document.getElementById(id);
const settings = [...document.querySelectorAll('[data-setting]')];
const tools = [...document.querySelectorAll('[data-tool]')];
const buttons = [...document.querySelectorAll('[data-action]')];
const tabs = [...document.querySelectorAll('[role="tab"][data-page]')];
const translation = [...document.querySelectorAll('[data-en]')]
    .map(element => ({ element, zh: element.textContent, en: element.dataset.en }));
const pathFields = ['sdkRoot', 'boardRoot', 'appRoot', 'outputParent', 'linker', 'socConfig', 'boardConfig'];
const buildActions = ['generate', 'compile', 'openOutput', 'terminal', 'segger', 'iar', 'localize', 'unlocalize'];
const log = get('log');
let language = 'zh';
let lastState;
let changingTools = false;
let activePage;
const featureData = new Map();
const word = (zh, en) => language === 'en' ? en : zh;

function send(action, field) {
    const form = { language };
    for (const input of settings) form[input.id] = input.type === 'checkbox' ? input.checked : input.value;
    if (action === 'environment') {
        form.overrides = Object.fromEntries(tools.map(input => [input.dataset.tool, input.value]));
        changingTools = false;
    }
    let input;
    if (action === 'faultReport') input = Object.fromEntries(['mcause', 'mepc', 'mtval'].map(key => [key, get(key).value]));
    vscode.postMessage({ action, field, form, input });
}

function options(input, items, selected) {
    const existing = [...input.options];
    if (existing.length !== items.length ||
        items.some((item, index) => existing[index].value !== item.value || existing[index].text !== item.label)) {
        input.replaceChildren(...items.map(item => {
            const option = new Option(item.label, item.value);
            option.title = item.value;
            return option;
        }));
    }
    input.value = selected ?? '';
}

function setLog(value) {
    const bottom = log.scrollHeight - log.clientHeight - log.scrollTop < 12;
    const firstEntry = !log.textContent && Boolean(value);
    log.textContent = value.slice(-1_000_000);
    const details = get('run-result');
    if (firstEntry || !value) details.open = firstEntry;
    if (bottom) log.scrollTop = log.scrollHeight;
}

function showPage(page, focus) {
    if (!tabs.some(tab => tab.dataset.page === page)) return;
    for (const tab of tabs) {
        const selected = tab.dataset.page === page;
        tab.setAttribute('aria-selected', String(selected));
        tab.tabIndex = selected ? 0 : -1;
        get(tab.getAttribute('aria-controls')).hidden = !selected;
    }
    if (focus) {
        requestAnimationFrame(() => {
            if (activePage === page) get(focus)?.scrollIntoView({ block: 'start' });
        });
    } else if (activePage && activePage !== page) {
        window.scrollTo(0, 0);
    }
    activePage = page;
}

function navigate(page) {
    showPage(page);
    send('navigate', page);
}

function renderWorkbench(state) {
    get('workspace-title').textContent = state.title;
    get('workspace-path').textContent = state.workspacePath ?? '';
    get('workspace-path').title = state.workspacePath ?? '';
    get('workbench-board').textContent = state.boardName ?? '—';
    const profile = state.form.profile;
    get('workbench-profile').textContent = profile
        ? state.form.buildType + ' · ' + profile[0].toUpperCase() + profile.slice(1) : '—';
    const firmware = get('workbench-elf');
    if (state.firmware.length === 1) {
        firmware.textContent = state.firmware[0];
    } else if (state.firmware.length > 1) {
        firmware.textContent = language === 'en' ? state.firmware.length + ' files · select when used'
            : state.firmware.length + ' 个文件，操作时选择';
    } else if (state.checkingFirmware) {
        firmware.textContent = language === 'en' ? 'Checking…' : '检测中…';
    } else {
        firmware.textContent = language === 'en' ? 'No ELF found' : '尚无可用 ELF';
    }
    firmware.title = state.firmware.join('\n');
    get('source-path').textContent = state.sourcePath ?? (state.canPreviewSources
        ? (language === 'en' ? 'Select a workspace project when previewing' : '预览时选择工作区工程')
        : (language === 'en' ? 'Open an HPM workspace with app/src' : '请打开包含 app/src 的 HPM 工程'));
    showPage(state.page, state.focus);
}

function renderFeedback(state) {
    const status = get('status');
    status.dataset.kind = state.statusKind ?? 'neutral';
    status.textContent = state.status;
    const label = get('hardware-hint');
    if (state.server) {
        label.textContent = 'GDB Server · 127.0.0.1:' + state.server;
    } else if (state.flash) {
        label.textContent = language === 'en'
            ? 'Flash uses the existing ELF. Debug uses the firmware already programmed on the board.'
            : '烧录使用已有 ELF。Flash 调试使用板上已烧录的固件。';
    } else {
        label.textContent = language === 'en' ? 'Select a Flash image type to program Flash. RAM debugging loads the ELF into RAM.'
            : '选择 Flash 固件类型后可烧录。RAM 调试会把 ELF 下载到 RAM。';
    }
}

function element(tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    return node;
}

function table(headings, rows) {
    const scroll = element('div');
    scroll.className = 'feature-table-wrap';
    const grid = element('table');
    grid.className = 'feature-table';
    const headers = element('tr');
    for (const heading of headings) {
        const cell = element('th', heading);
        cell.scope = 'col';
        headers.append(cell);
    }
    const head = element('thead');
    head.append(headers);
    const body = element('tbody');
    for (const values of rows) {
        const row = element('tr');
        for (const value of values) {
            const cell = element('td');
            if (value instanceof Node) cell.append(value);
            else cell.textContent = value ?? '—';
            row.append(cell);
        }
        body.append(row);
    }
    grid.append(head, body);
    scroll.append(grid);
    return scroll;
}

function expandable(title, child) {
    const details = element('details');
    details.append(element('summary', title), child);
    return details;
}

const hex = value => Number.isFinite(value) ? '0x' + value.toString(16).padStart(8, '0') : undefined;
const size = value => Number.isFinite(value) ? value.toLocaleString() + ' B' : undefined;

function renderFeature(feature, data) {
    const result = get(feature + '-result');
    if (!result) return;
    if (feature === 'history') {
        if (!data.entries.length) {
            result.replaceChildren(element('p', word('这个工作区暂无变更记录。', 'No changes recorded in this workspace.')));
            return;
        }
        const rows = data.entries.map(entry => {
            const button = element('button', word('预览恢复', 'Preview restore'));
            button.type = 'button';
            button.className = 'quiet';
            button.addEventListener('click', () => send('restoreHistory', entry.id));
            const time = new Date(entry.time).toLocaleString();
            return [time, entry.label, entry.files.map(file => file.file).join('\n'), button];
        });
        result.replaceChildren(table([word('时间', 'Time'), word('操作', 'Change'), word('文件', 'File'), word('恢复', 'Restore')], rows));
    }
    if (feature === 'inspectProbe') {
        const titles = { script: word('OpenOCD 脚本', 'OpenOCD scripts'), probe: word('探针', 'Probe'),
            target: word('HPM 目标', 'HPM target'), flash: 'Flash bank' };
        const states = {
            ok: word('通过', 'Passed'), failed: word('失败', 'Failed'),
            unknown: word('待确认', 'Unknown'), skipped: word('未执行', 'Skipped'),
        };
        result.replaceChildren(table([word('阶段', 'Stage'), word('状态', 'Status'), word('详情', 'Details')],
            Object.entries(titles).map(([key, label]) => {
                const stage = data[key];
                const status = element('span', states[stage.status] ?? stage.status);
                status.className = 'check-status';
                status.dataset.kind = stage.status;
                const devices = stage.devices?.map(device => device.name || device.instanceId).filter(Boolean).join(', ');
                return [label, status, devices ? stage.message + '\n' + devices : stage.message];
            })));
    }
    if (feature === 'firmwareReport') {
        result.replaceChildren(
            element('code', data.elf),
            table([word('内存区域', 'Memory region'), word('起始地址', 'Start'), word('已用', 'Used'), word('容量', 'Capacity'), word('占用率', 'Usage')],
                data.regions.map(region => [
                    region.name, hex(region.origin), size(region.used), size(region.length),
                    region.length ? (region.used * 100 / region.length).toFixed(1) + '%' : undefined,
                ])),
            expandable(word('ELF 区段', 'ELF sections'), table(
                [word('区段', 'Section'), 'VMA', 'LMA', word('大小', 'Size')],
                data.sections.map(section => [section.name, hex(section.vma), hex(section.lma), size(section.size)]))),
            expandable(word('函数和变量大小', 'Function and variable sizes'), table(
                [word('符号', 'Symbol'), word('类别', 'Kind'), word('地址', 'Address'), word('大小', 'Size')],
                data.symbols.map(symbol => [symbol.name, symbol.kind, hex(symbol.address), size(symbol.size)]))),
            expandable(word('目标文件大小', 'Object file sizes'), table(
                [word('目标文件', 'Object file'), word('大小', 'Size')],
                data.objects.map(object => [object.name, size(object.size)]))),
            ...data.notes.map(note => element('p', note)),
        );
    }
    if (feature === 'faultReport') {
        const location = data.frames.map(frame => [frame.function, frame.file && (frame.file + (frame.line ? ':' + frame.line : ''))]
            .filter(Boolean).join(' · '));
        const title = data.description + ' · ' + (data.interrupt ? word('中断', 'Interrupt') : word('异常', 'Exception')) + ' ' + data.code;
        result.replaceChildren(element('strong', title), element('p', [
            'mcause ' + data.mcause, 'mepc ' + data.mepc, data.mtval && 'mtval ' + data.mtval,
        ].filter(Boolean).join(' · ')), ...[...location, ...data.evidence].map(line => element('p', line)));
    }
    if (feature === 'tasks') {
        if (!data.length) {
            result.replaceChildren(element('p', word('当前没有已创建的 FreeRTOS 任务。', 'No FreeRTOS tasks have been created.')));
            return;
        }
        result.replaceChildren(table([
            word('任务', 'Task'), word('状态', 'State'), word('优先级', 'Priority'), 'Core', 'TCB',
            word('栈基址', 'Stack base'), word('已保存栈指针', 'Saved stack pointer'), word('栈边界', 'Stack limit'),
        ], data.map(task => [task.name, task.status, task.priority, task.core, hex(task.address),
            hex(task.stack), hex(task.top), hex(task.end)])));
    }
}

function render(state) {
    if (lastState?.form.sdkRoot !== state.form.sdkRoot) changingTools = false;
    lastState = state;
    const form = state.form;
    const previousLanguage = language;
    language = form.language ?? 'zh';
    document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN';
    for (const { element, zh, en } of translation) element.textContent = language === 'en' ? en : zh;
    get('language').textContent = language === 'en' ? '中文' : 'English';
    get('language').disabled = state.busy;
    renderWorkbench(state);
    for (const key of pathFields) {
        const element = get(key);
        const value = form[key] ?? '';
        if (element.tagName === 'INPUT') {
            if (element.readOnly || element !== document.activeElement) element.value = value;
        }
        else {
            element.textContent = value;
            element.hidden = !value;
        }
    }
    options(get('board'), state.boards, form.board);
    options(get('app'), state.apps, form.app);
    for (const [id, items] of [['buildType', state.types], ['profile', state.profiles]]) {
        options(get(id), items.map(value => ({ value, label: value })), form[id]);
    }
    for (const key of ['folder', 'transport', 'speed', 'serial', 'port']) {
        const input = get(key);
        if (input !== document.activeElement) input.value = form[key] ?? '';
    }
    get('showSecondary').checked = Boolean(form.showSecondary);
    if (!changingTools) {
        for (const input of tools) {
            const value = form.overrides[input.dataset.tool] ?? '';
            if (input.tagName === 'SELECT') {
                options(input, [{ value: '', label: language === 'en' ? 'Automatic' : '自动' },
                    ...state.variants.map(variant => ({ value: variant, label: variant }))], value);
            } else {
                input.value = value;
            }
        }
    }
    get('output').value = state.output;
    get('problem').textContent = state.problem;
    get('problem').hidden = !state.problem;
    get('settings').disabled = state.busy;

    for (const button of buttons) {
        const action = button.dataset.action;
        if (buildActions.includes(action)) button.disabled = !state.canBuild;
        if (action === 'refresh') button.disabled = state.busy;
        if (action === 'clearLog') button.disabled = state.busy;
        if (action === 'previewSources') button.disabled = !state.canPreviewSources;
        if (action === 'chooseSourceProject') button.hidden = !state.hasOtherSourceProjects;
        if (action === 'environment') button.disabled = !form.sdkRoot;
        if (action === 'clearPath') button.disabled = !form[button.dataset.field];
        if (action === 'sdkDoc') button.disabled = !state.hasDocs.sdk;
        if (action === 'boardDoc') button.disabled = !state.hasDocs.board;
        if (action === 'appDoc') button.disabled = !state.hasDocs.app;
        if (action === 'flash') {
            button.disabled = !state.canBuild || !state.flash || Boolean(state.server);
            button.title = state.canBuild && !state.flash
                ? (language === 'en' ? 'Select a Flash image type' : '选择 Flash 固件类型后可烧录') : '';
        }
        if (action === 'debug') button.disabled = !state.canBuild || !state.canDebug || Boolean(state.server);
        if (action === 'server') {
            button.hidden = Boolean(state.server);
            button.disabled = !state.boardReady;
        }
        if (action === 'stopServer') button.hidden = !state.server;
        if (action === 'clangd' || (['faultReport', 'firmwareReport'].includes(action) && !button.dataset.field)) button.disabled = !state.canBuild;
        if (action === 'inspectProbe') button.disabled = !state.boardReady;
        if (action === 'connectProbe') button.disabled = !state.boardReady || Boolean(state.server);
        if (action === 'tasks') button.disabled = !state.server;
    }
    renderFeedback(state);
    if (previousLanguage !== language) for (const [feature, data] of featureData) renderFeature(feature, data);
}

for (const button of buttons) button.addEventListener('click', () => send(button.dataset.action, button.dataset.field));
for (const link of document.querySelectorAll('[data-navigate]')) {
    link.addEventListener('click', () => {
        const page = link.dataset.navigate;
        navigate(page);
        tabs.find(tab => tab.dataset.page === page)?.focus();
    });
}
for (const [index, tab] of tabs.entries()) {
    tab.addEventListener('click', () => navigate(tab.dataset.page));
    tab.addEventListener('keydown', event => {
        let next;
        if (event.key === 'ArrowRight') next = (index + 1) % tabs.length;
        if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length;
        if (event.key === 'Home') next = 0;
        if (event.key === 'End') next = tabs.length - 1;
        if (next === undefined) return;
        event.preventDefault();
        navigate(tabs[next].dataset.page);
        tabs[next].focus();
    });
}
for (const input of settings) input.addEventListener('change', () => send('form'));
for (const input of tools) input.addEventListener('input', () => { changingTools = true; });
get('language').addEventListener('click', () => {
    language = language === 'zh' ? 'en' : 'zh';
    send('form');
});
get('form').addEventListener('submit', event => event.preventDefault());
window.addEventListener('message', ({ data }) => {
    if (data?.type === 'state') render(data);
    if (data?.type === 'log') setLog(log.textContent + data.chunk);
    if (data?.type === 'replaceLog') setLog(data.chunk);
    if (data?.type === 'feature') {
        featureData.set(data.feature, data.data);
        renderFeature(data.feature, data.data);
    }
});
send('ready');
