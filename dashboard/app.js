import { mountAgents } from './agents-ui.js';
import { mountSimulator } from './simulator-ui.js';
let tab = 'overview',
    pageNumber = 1,
    pageRows = [],
    revision = 0,
    toastTimer,
    searchTimer,
    requestSequence = 0;
function notify(message) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    toastTimer = setTimeout(() => ($('toast').textContent = ''), 2800);
}
function failure(e) {
    $('notice').textContent = e.message;
}
if (location.hash) {
    sessionStorage.setItem('access', location.hash.slice(1));
    history.replaceState(null, '', '/');
}
const $ = (id) => document.getElementById(id);
const el = (tag, text) => {
    const e = document.createElement(tag);
    e.textContent = text;
    return e;
};
let state, selected, token;
function theme(mode) {
    document.documentElement.dataset.mode = mode;
    $('theme').textContent = mode === 'dark' ? 'Light mode' : 'Dark mode';
    localStorage.setItem('mode', mode);
}
theme(
    localStorage.getItem('mode') ||
        (matchMedia('(prefers-color-scheme:dark)').matches ? 'dark' : 'light'),
);
$('theme').onclick = () => {
    const mode = document.documentElement.dataset.mode === 'dark' ? 'light' : 'dark';
    theme(mode);
    request('/settings', { theme: mode }).catch(failure);
    chart();
};
function show(id) {
    tab = id;
    $('notice').textContent = '';
    if (id === 'settings') audit().catch(failure);
    for (const s of document.querySelectorAll('main > section')) s.hidden = s.id !== id;
    for (const b of document.querySelectorAll('nav button'))
        b.setAttribute('aria-current', String(b.dataset.tab === id));
    if (state) render();
}
for (const b of document.querySelectorAll('nav button')) b.onclick = () => show(b.dataset.tab);
show('overview');
$('notice').onclick = () => {
    $('notice').textContent = '';
};
async function request(path, data) {
    const r = await fetch(path, {
        method: data ? 'POST' : 'GET',
        headers: {
            'X-Zen-Dashboard': sessionStorage.getItem('access') ?? '',
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(data),
    });
    if (r.status === 403) throw Error('Open the private startup URL from your terminal.');
    const value = await r.json();
    if (!r.ok || value.error) throw Error(value.error ?? 'Request failed');
    return value;
}
function action(id, fn) {
    $(id).onclick = async () => {
        $('notice').textContent = '';
        $(id).disabled = true;
        $(id).setAttribute('aria-busy', 'true');
        try {
            if ((await fn()) !== false && !$('notice').textContent) notify('Action completed');
        } catch (e) {
            $('notice').textContent = e.message;
        } finally {
            $(id).removeAttribute('aria-busy');
            $(id).disabled = id === 'next' && !token;
        }
    };
}
function roster() {
    const project = state.projects[Number($('project').value)];
    $('roster').replaceChildren(
        ...project.agents.map((a) => {
            const card = el('div', '');
            card.className = 'agent';
            card.append(
                el('strong', a.name + (a.name === project.entry ? ' · Entry' : '')),
                el('p', a.description),
                el(
                    'small',
                    a.handoffs.length
                        ? 'Hands off to → ' + a.handoffs.join(', ')
                        : 'No declared handoffs',
                ),
            );
            return card;
        }),
    );
}
$('project').onchange = roster;
async function launch(kind, extra = {}) {
    const r = await request('/execute', { kind, project: Number($('project').value), ...extra });
    selected = r.id;
    pageNumber = 1;
    $('filter').value = '';
    $('search').value = '';
    show('logs');
    await refresh();
}
action('run', () =>
    confirm('Start this workflow using the configured provider? Model calls can incur charges.')
        ? launch('run', {
              tasks: $('tasks')
                  .value.split('\n')
                  .filter((t) => t.trim()),
          })
        : false,
);
action('check', () => launch('check'));
action('stop', async () => {
    if (!confirm('Stop this running process?')) return false;
    await request('/stop', { id: selected });
    await refresh();
});
for (const [id, label] of Object.entries({
    pagination: 'Pagination',
    runtime: 'Runtime',
    http: 'HTTP server',
})) {
    const card = el('article', '');
    const button = el('button', 'Run suite');
    button.id = 'suite-' + id;
    const total = el('p', '');
    total.id = 'total-' + id;
    card.append(el('h2', label), total, button);
    $('suites').append(card);
    action(button.id, () => launch('tests', { suite: id }));
}
async function page(cursor) {
    const data = await request('/page', {
        items: JSON.parse($('records').value),
        token: cursor,
        size: +$('size').value,
        pages: +$('pages').value,
    });
    token = data.nextToken;
    $('next').disabled = !token;
    $('output').textContent = JSON.stringify(data, null, 2);
}
for (const id of ['records', 'size', 'pages'])
    $(id).oninput = () => {
        token = null;
        $('next').disabled = true;
    };
action('first', () => page());
action('next', () => page(token));
function rows(id, list) {
    const host = $(id);
    const signature = JSON.stringify(list);
    if (host.dataset.signature === signature && !list.some((r) => r.status === 'running')) return;
    host.dataset.signature = signature;
    const active = host.contains(document.activeElement) ? document.activeElement.dataset.id : null;
    host.replaceChildren(
        ...list.map((r) => {
            const button = el('button', '');
            button.className = 'execution';
            button.dataset.id = r.id;
            const badge = el('small', r.status);
            badge.className = r.status;
            button.append(
                el('span', new Date(r.start).toLocaleString()),
                el('b', r.label),
                el('span', r.tests ? r.tests.passed + '/' + r.tests.total + ' passed' : ''),
                el('span', (r.ms ?? Date.now() - r.start) + ' ms'),
                badge,
            );
            button.onclick = () => {
                selected = r.id;
                show('logs');
                $('detail').scrollIntoView({ block: 'nearest' });
            };
            return button;
        }),
    );
    if (active) host.querySelector('[data-id="' + active + '"]')?.focus({ preventScroll: true });
    if (!list.length)
        host.append(el('p', 'No matching runs. Try another filter or start a test suite.'));
}
function chart() {
    const c = $('chart'),
        g = c.getContext('2d'),
        w = c.clientWidth;
    if (!w) return;
    c.width = w * 2;
    c.height = 320;
    g.scale(2, 2);
    const values = state.samples.map((s) => s[$('metric').value]);
    const max = Math.max(1, ...values);
    g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--line');
    for (let y = 12; y < 160; y += 35) {
        g.beginPath();
        g.moveTo(0, y);
        g.lineTo(w, y);
        g.stroke();
    }
    g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent');
    g.lineWidth = 2.5;
    g.beginPath();
    values.forEach((v, i) =>
        g.lineTo(w * (1 - (values.length - 1 - i) / 59), 152 - (140 * v) / max),
    );
    g.stroke();
    $('latest').textContent = values.length
        ? 'Latest ' + values.at(-1) + ' · Peak ' + Math.max(...values)
        : 'Collecting samples';
}
function render() {
    const h = state.history;
    const stats = state.summary;
    const done = stats.failed + stats.passed;
    const metrics = [
        [
            'Agents',
            state.projects.reduce((n, p) => n + p.agents.length, 0) + state.managed.agents.length,
        ],
        ['Running', stats.running],
        ['Completed', stats.passed],
        ['Failed', stats.failed],
    ];
    const duration = (v) => (v == null ? 'Unavailable' : Math.round(v) + ' ms');
    $('stats').replaceChildren(
        ...[
            ['Uptime', Math.floor(state.uptime / 60) + 'm ' + (state.uptime % 60) + 's'],
            ['Stopped', stats.stopped],
            ['Success rate', done ? ((100 * stats.passed) / done).toFixed(1) + '%' : 'Unavailable'],
            ['Failure rate', done ? ((100 * stats.failed) / done).toFixed(1) + '%' : 'Unavailable'],
            ['Mean run time', duration(stats.avgMs)],
            ['Mean API latency', duration(stats.apiMs)],
        ].map(([k, v]) => {
            const d = el('div', '');
            d.append(el('span', k), el('strong', v));
            return d;
        }),
    );
    $('usage').textContent =
        (stats.usage.length
            ? stats.usage
                  .map(
                      (u) =>
                          u.provider +
                          ' · ' +
                          u.inputTokens +
                          ' input · ' +
                          u.outputTokens +
                          ' output · ' +
                          (u.inputTokens + u.outputTokens) +
                          ' total tokens',
                  )
                  .join(' / ')
            : 'Token usage unavailable') + ' · Cost unavailable';
    renderAgents?.(state);
    renderSimulator?.(state);
    $('metrics').replaceChildren(
        ...metrics.map(([name, value]) => {
            const card = el('article', '');
            card.append(el('span', name), el('strong', value));
            return card;
        }),
    );
    chart();
    rows('recent', h.slice(0, 5));
    for (const key of ['pagination', 'runtime', 'http']) {
        const report = stats.tests[key];
        $('total-' + key).textContent = report?.runs
            ? report.passed +
              ' passed · ' +
              report.failed +
              ' failed across ' +
              report.runs +
              ' runs'
            : 'No completed reports';
    }
    if (tab === 'logs') loadHistory().catch(failure);
    if (tab === 'tests')
        request('/history', { kind: 'tests', limit: 20, page: 1 })
            .then((data) => rows('results', data.rows))
            .catch(failure);
}
const controls = { request, action, $, launch, show, refresh };
const renderAgents = mountAgents(controls),
    renderSimulator = mountSimulator(controls);
async function loadHistory() {
    const seq = ++revision;
    const limit = state.settings.pageSize;
    const data = await request('/history', {
        q: $('search').value,
        status: $('filter').value || undefined,
        page: pageNumber,
        limit,
    });
    if (seq !== revision) return;
    pageRows = data.rows;
    rows('runs', pageRows);
    $('range').textContent =
        'Page ' +
        pageNumber +
        ' of ' +
        Math.max(1, Math.ceil(data.total / limit)) +
        ' · ' +
        data.total +
        ' runs';
    $('previous').disabled = pageNumber <= 1;
    $('forward').disabled = pageNumber * limit >= data.total;
    if (!selected) return;
    const item = await request('/detail', { id: selected });
    if (seq !== revision) return;
    $('stop').hidden = !item.canStop || item.stopRequested;
    $('detail').textContent = item.label + ' · ' + item.status;
    $('debug').textContent = item.log || 'No output yet.';
}
function download(name, value) {
    const link = el('a', '');
    link.href = URL.createObjectURL(
        new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
    );
    link.download = name + '.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
$('export').onclick = () => download('executions', pageRows);
action('performance-export', async () =>
    download('performance', await request('/performance', {})),
);
$('previous').onclick = () => {
    pageNumber--;
    loadHistory().catch(failure);
};
$('forward').onclick = () => {
    pageNumber++;
    loadHistory().catch(failure);
};
$('metric').onchange = chart;
$('search').oninput = $('filter').onchange = () => {
    pageNumber = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => loadHistory().catch(failure), 220);
};
$('page-size').onchange = async () => {
    try {
        state.settings = await request('/settings', { pageSize: +$('page-size').value });
        pageNumber = 1;
        notify('Preference saved');
    } catch (e) {
        failure(e);
    }
};
async function audit() {
    const events = await request('/audit', {});
    $('audit-list').textContent =
        events.map((e) => new Date(e.time).toLocaleString() + '   ' + e.action).join('\n') ||
        'No audit events yet.';
}
action('audit-refresh', audit);
action('cleanup', async () => {
    if (
        !$('days').reportValidity() ||
        !confirm('Permanently remove older history, samples and audit events?')
    )
        return false;
    const result = await request('/cleanup', { confirm: true, days: +$('days').value });
    pageNumber = 1;
    selected = undefined;
    $('debug').textContent = 'Choose an execution.';
    $('detail').textContent = 'Execution details';
    $('stop').hidden = true;
    await audit();
    await refresh();
    notify(
        'Removed ' +
            result.executions +
            ' executions, ' +
            result.samples +
            ' samples and ' +
            result.audits +
            ' audit events',
    );
    return false;
});
async function refresh() {
    const sequence = ++requestSequence;
    try {
        const fresh = await request('/state');
        if (sequence !== requestSequence) return;
        if (!state) {
            if (fresh.settings.theme !== 'auto') theme(fresh.settings.theme);
            $('page-size').value = fresh.settings.pageSize;
            $('project').replaceChildren(...fresh.projects.map((p) => new Option(p.name, p.id)));
            state = fresh;
            roster();
        }
        state = fresh;
        $('health').textContent = '● Live · Local';
        render();
    } catch (e) {
        $('health').textContent = 'Disconnected';
        $('notice').textContent = e.message;
    }
}
async function poll() {
    if (!document.hidden || !state) await refresh();
    setTimeout(poll, state?.summary.running ? 1600 : 4000);
}
poll();
