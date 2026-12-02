'use strict';

const api = acquireVsCodeApi();
const get = id => document.getElementById(id);
const send = (action, data = {}) => api.postMessage({ action, ...data });
const hex = value => Number.isInteger(value) ? '0x' + value.toString(16).toUpperCase().padStart(8, '0') : '—';
const content = (tag, text) => {
    const element = document.createElement(tag);
    if (text !== undefined) element.textContent = text;
    return element;
};
const tabs = [...document.querySelectorAll('[data-page]')];
let registers = [];
let connected = false;
let verified = false;

function row(values) {
    const item = content('tr');
    for (const value of values) {
        const cell = content('td');
        if (value instanceof Node) cell.append(value);
        else cell.textContent = value ?? '—';
        item.append(cell);
    }
    return item;
}

function status(message) {
    const notice = get('notice');
    notice.hidden = !message.text;
    notice.textContent = message.text ?? '';
    notice.dataset.error = String(Boolean(message.error));
}

function renderRegisters() {
    const query = get('register-filter').value.trim().toLowerCase();
    get('registers').replaceChildren(...registers.flatMap((register, value) => {
        const address = hex(register.address);
        if (query && !(register.name + ' ' + address).toLowerCase().includes(query)) return [];
        const button = content('button', register.sideEffect ? '有副作用，读取…' : '读取');
        button.type = 'button';
        button.disabled = !connected || /^write/i.test(register.access);
        button.onclick = () => send('readRegister', { value });
        return [row([register.name, address, register.width * 8 + ' bit', button])];
    }));
}

function renderContext(state) {
    for (const tab of tabs) {
        const selected = tab.dataset.page === state.page;
        get('page-' + tab.dataset.page).hidden = !selected;
        if (selected) tab.setAttribute('aria-current', 'page');
        else tab.removeAttribute('aria-current');
    }
    const cores = state.cores.length ? state.cores : [0];
    const core = get('core');
    core.replaceChildren(...cores.map(value => new Option('Core ' + value, String(value))));
    core.value = String(state.core);
    core.disabled = cores.length < 2;
    get('interval').value = state.interval;
    connected = Boolean(state.probe);
    verified = Boolean(state.probe?.verified);
    const stateName = { running: '运行中', halted: '已暂停' }[state.probe?.state] ?? state.probe?.state;
    get('session').textContent = state.probe
        ? [state.soc, 'SBA', stateName, state.firmware?.split(/[\\/]/).at(-1)].filter(Boolean).join(' · ')
        : '等待 HPM 调试会话';
    get('session').title = state.firmware ?? '';
    get('read-tasks').disabled = !connected || !state.firmware;
    get('read-memory').disabled = !connected;
    get('verify').textContent = verified ? '固件已校验' : '校验板上固件';
    get('verify').disabled = !connected || verified || !state.firmware;
    get('write-memory').disabled = !verified || !get('memory-bytes').value.trim();
    renderRegisters();
}

function memoryRequest(action) {
    if (!get('memory-form').reportValidity()) return;
    send(action, {
        address: get('memory-address').value,
        length: Number(get('memory-length').value),
        bytes: get('memory-bytes').value,
    });
}

for (const tab of tabs) tab.onclick = () => send('page', { page: tab.dataset.page });
get('core').onchange = event => send('core', { value: Number(event.target.value) });
get('interval').onchange = event => send('interval', { value: Number(event.target.value) });
get('load-svd').onclick = () => send('loadSvd');
get('register-group').onchange = event => send('registerGroup', { value: Number(event.target.value) });
get('register-filter').oninput = renderRegisters;
get('read-tasks').onclick = () => send('tasks');
get('verify').onclick = () => send('verify');
get('memory-form').onsubmit = event => { event.preventDefault(); memoryRequest('readMemory'); };
get('write-memory').onclick = () => memoryRequest('writeMemory');
get('memory-bytes').oninput = () => { get('write-memory').disabled = !verified || !get('memory-bytes').value.trim(); };

window.addEventListener('message', ({ data: message }) => {
    const data = message?.data;
    switch (message?.type) {
        case 'context': renderContext(data); break;
        case 'message': status(data); break;
        case 'svd': {
            get('svd-name').textContent = data.name + ' · ' + data.file;
            const group = get('register-group');
            group.replaceChildren(...data.groups.map((name, index) => new Option(name, String(index))));
            group.disabled = false;
            break;
        }
        case 'registers':
            registers = data;
            renderRegisters();
            get('register-value').replaceChildren();
            break;
        case 'register': {
            const table = content('table');
            table.setAttribute('aria-label', '位域');
            const body = content('tbody');
            body.append(...data.fields.map(field => row([field.name,
                field.width === 1 ? field.lsb : (field.lsb + field.width - 1) + ':' + field.lsb,
                field.value, field.label])));
            table.append(body);
            get('register-value').replaceChildren(content('strong', data.name + ' · ' + hex(data.raw)), table);
            break;
        }
        case 'tasks':
            get('task-time').textContent = data.error ? '本次快照无效' : new Date(data.time).toLocaleTimeString();
            get('tasks').replaceChildren(...(data.result ?? []).map(task =>
                row([task.name, task.status, task.priority, task.core, hex(task.address), hex(task.stack), hex(task.top), hex(task.end)])));
            if (!data.error) status({});
            break;
        case 'memory':
            get('memory').replaceChildren(...data.rows.map(memory => row([hex(memory.address), memory.hex, memory.ascii])));
            get('memory-state').textContent = (data.written ? '已写入 ' + data.written + ' 字节 · ' : '') +
                (data.coherent ? '一致性已确认的 RAM' : '总线侧读数 · 缓存一致性未确认');
            status({});
            break;
        case 'clear':
            for (const id of ['register-value', 'tasks', 'task-time', 'memory', 'memory-state']) get(id).replaceChildren();
            break;
    }
});
send('ready');
