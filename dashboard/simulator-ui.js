export function mountSimulator({ request, action, $, refresh }) {
    const text = (id, value) => {
        $(id).textContent = value;
    };
    const json = (id) => JSON.parse($(id).value);
    const pretty = (value) => JSON.stringify(value, null, 2);
    $('records')
        .closest('label')
        .insertAdjacentHTML('afterend', '<button id="format-records">Format records</button>');
    $('target').insertAdjacentHTML(
        'afterend',
        '<button id="load-spec">Load paged OpenAPI example</button><label hidden id="op-label">Operation<select id="operation"></select></label><p id="op-hint"></p>',
    );
    $('stream')
        .closest('label')
        .insertAdjacentHTML(
            'beforebegin',
            '<label>Query parameters<input id="query" placeholder="limit=10&amp;cursor=…" /></label><label>Request headers (JSON)<textarea rows="2" id="sim-headers">{}</textarea></label><small>Accept, Accept-Language, X-Request-ID and X-Correlation-ID only</small>',
        );
    $('send').insertAdjacentHTML('beforebegin', '<button id="format-body">Format body</button> ');
    $('output').insertAdjacentHTML(
        'beforebegin',
        '<p role="status" id="bench-status"></p><p id="cursor-info"></p>',
    );
    $('output').insertAdjacentHTML(
        'afterend',
        '<details id="bench-report" hidden><summary>Response headers and request timings</summary><pre id="bench-details"></pre><button id="bench-export">Download report</button></details>',
    );
    $('output')
        .closest('article')
        .insertAdjacentHTML(
            'beforebegin',
            [
                '<article><h2>Load and fault testing</h2>',
                '<p>Repeat the first page of your records locally or repeat a Gym GET. Delay applies before each attempt. Injected 503 responses skip the target.</p>',
                '<div class="grid"><label>Requests (1–50)<input type="number" min="1" max="50" value="1" id="bench-count"></label>',
                '<label>Concurrency (1–4)<input type="number" min="1" max="4" value="1" id="bench-parallel"></label>',
                '<label>Delay per request (0–2000 ms)<input type="number" min="0" max="2000" value="0" id="bench-delay"></label>',
                '<label>Fail every Nth attempt (0 disables)<input type="number" min="0" max="50" value="0" id="bench-failure"></label></div>',
                '<button id="bench-start">Benchmark records</button> <button id="bench-live" disabled>Run Gym GET</button> <button id="bench-cancel" disabled>Cancel requests</button></article>',
            ].join(''),
        );
    let current,
        connected = false,
        report;
    for (const [button, id] of [
        ['format-records', 'records'],
        ['format-body', 'payload'],
    ]) {
        action(button, () => {
            $(id).value = pretty(json(id));
            $(id).dispatchEvent(new Event('input'));
        });
    }
    action('load-spec', async () => {
        const { operations } = await request('/sim/catalog', {});
        $('operation').replaceChildren(
            ...operations.map(
                (op, index) => new Option(op.method + ' ' + op.path + ' · ' + op.id, String(index)),
            ),
        );
        $('op-label').hidden = false;
        $('operation').onchange = () => {
            const op = operations[Number($('operation').value)];
            $('method').value = op.method;
            buttons();
            $('path').value = op.path;
            $('query').value = '';
            text(
                'op-hint',
                op.query.length
                    ? 'Query fields · ' + op.query.join(', ')
                    : 'No declared query parameters',
            );
        };
        $('operation').onchange();
    });
    function buttons() {
        $('send').disabled = !!current || !connected;
        $('bench-live').disabled = !!current || !connected || $('method').value !== 'GET';
        $('bench-start').disabled = !!current;
        $('bench-cancel').disabled = !current;
        $('first').closest('article').inert = !!current;
        $('method').disabled = !!current;
        $('operation').disabled = !!current;
    }
    $('method').addEventListener('change', buttons);
    const value = (id) => $(id).value;
    const numeric = (id) => $(id).valueAsNumber;
    async function run(local, benchmark) {
        if (current) return;
        const controls = benchmark
            ? {
                  count: numeric('bench-count'),
                  concurrency: numeric('bench-parallel'),
                  delay: numeric('bench-delay'),
                  failEvery: numeric('bench-failure'),
              }
            : { count: 1 };
        if (
            benchmark &&
            ['bench-count', 'bench-parallel', 'bench-delay', 'bench-failure'].some(
                (id) => !Number.isInteger(numeric(id)) || !$(id).checkValidity(),
            )
        )
            throw Error('Check request limits and enter whole numbers.');
        if (controls.concurrency > controls.count || controls.failEvery > controls.count)
            throw Error('Concurrency and failure interval cannot exceed the request count.');
        const data = local
            ? { items: json('records'), size: numeric('size'), pages: numeric('pages') }
            : {
                  method: value('method'),
                  path: value('path'),
                  query: value('query'),
                  stream: value('stream'),
                  headers: json('sim-headers'),
                  body: value('method') === 'GET' ? '' : value('payload'),
              };
        if (!local && benchmark && data.method !== 'GET')
            throw Error('Repeat requests require GET.');
        if (
            !local &&
            (data.method !== 'GET' || controls.count > 1) &&
            !confirm(
                'Send ' +
                    controls.count +
                    ' ' +
                    data.method +
                    ' request(s) to local Gym? This can change data or use provider credits.',
            )
        )
            return false;
        if (!local && data.body) JSON.parse(data.body);
        current = crypto.randomUUID();
        buttons();
        $('bench-report').hidden = true;
        text('bench-status', 'Running up to ' + controls.count + ' request(s)…');
        text('output', '');
        try {
            const result = await request(local ? '/sim/benchmark' : '/simulate', {
                id: current,
                ...controls,
                ...data,
            });
            const { id, summary, results, ms, headers, status, output, problem } = result;
            report = { id, summary, results, ms };
            text('bench-details', pretty({ headers, ...report }));
            $('bench-report').hidden = false;
            text(
                'bench-status',
                [
                    problem,
                    local ? 'Offline Gym' : status ? 'HTTP ' + status : null,
                    summary.passed + '/' + summary.count + ' passed',
                    ms + ' ms',
                    summary.bytes + ' bytes',
                    summary.p95ms !== null ? 'p95 ' + summary.p95ms + ' ms' : null,
                ]
                    .filter(Boolean)
                    .join(' · '),
            );
            let content = output;
            if (output)
                try {
                    content = pretty(JSON.parse(output));
                } catch {
                    /* Text response */
                }
            text('output', content || problem || 'No response body.');
            await refresh();
            return !problem && !summary.failed;
        } catch (error) {
            text('bench-status', 'Request failed');
            throw error;
        } finally {
            current = null;
            buttons();
        }
    }
    action('send', () => run(false, false));
    action('bench-live', () => run(false, true));
    action('bench-start', () => run(true, true));
    $('bench-cancel').onclick = async () => {
        if (!current) return;
        try {
            await request('/sim/cancel', { id: current });
        } catch (e) {
            if (current) text('notice', e.message);
        }
    };
    $('bench-export').onclick = () => {
        const link = document.createElement('a');
        link.href = URL.createObjectURL(new Blob([pretty(report)], { type: 'application/json' }));
        link.download = 'gym-' + report.id + '.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    };
    for (const id of ['first', 'next'])
        $(id).addEventListener('click', () => {
            $('bench-report').hidden = true;
            text('bench-status', '');
        });
    const observer = new MutationObserver(() => {
        text('cursor-info', '');
        try {
            const page = JSON.parse($('output').textContent);
            if (page.nextToken === null) {
                text('cursor-info', 'Final page');
                return;
            }
            if (typeof page.nextToken !== 'string' || page.nextToken.length > 8192) return;
            const decoded = JSON.parse(
                atob(page.nextToken.replaceAll('-', '+').replaceAll('_', '/')),
            );
            if (Number.isSafeInteger(decoded.o) && decoded.o >= 0)
                text(
                    'cursor-info',
                    'Next offset ' +
                        decoded.o +
                        (Number.isSafeInteger(decoded.total) ? ' of ' + decoded.total : ''),
                );
        } catch {
            /* Opaque token or non-JSON response */
        }
    });
    observer.observe($('output'), { childList: true });
    return (state) => {
        const gym = state.gym;
        if (connected !== Boolean(gym) || !$('target').textContent) {
            connected = Boolean(gym);
            text(
                'target',
                gym ??
                    'Set ZEN_DASH_GYM_PORT and restart to connect. Local cursor tests work offline.',
            );
            buttons();
        }
    };
}
