export function mountAgents({ request, action, $, refresh }) {
    const mount = (host, html) => {
        const container = document.createElement('div');
        container.innerHTML = html;
        $(host).append(container);
    };
    mount(
        'agents',
        /* HTML */ `<article>
            <h2>Managed agents</h2>
            <p>
                Create a separate agent or select one to edit its settings. Changes leave imported
                projects untouched.
            </p>
            <label>Saved agent<select id="agent-choice"></select></label>
            <div class="row">
                <label
                    >Agent name<input
                        id="agent-name"
                        maxlength="40"
                        placeholder="api-reviewer" /></label
                ><label
                    >Status<select id="agent-enable">
                        <option value="yes">Enabled</option>
                        <option value="no">Disabled</option>
                    </select></label
                >
            </div>
            <div class="row">
                <label
                    >Provider<select id="agent-provider">
                        <option>openai</option>
                        <option>anthropic</option>
                        <option>google</option>
                        <option>vertex</option>
                        <option>openrouter</option>
                    </select></label
                ><label
                    >Model ID<input
                        id="agent-model"
                        maxlength="201"
                        value="gpt-4.1-mini"
                        list="managed-models" /></label
                ><datalist id="managed-models"></datalist>
            </div>
            <label
                >System prompt<textarea id="agent-prompt" rows="4" maxlength="4000"></textarea>
            </label>
            <div class="row">
                <label
                    >Workspace tools<select id="agent-tools">
                        <option value="0">None</option>
                        <option value="1">List and find files</option>
                        <option value="2">List, find and read files</option>
                    </select></label
                ><label
                    >Timeout in seconds<input
                        id="agent-timeout"
                        type="number"
                        min="10"
                        max="300"
                        value="90"
                /></label>
            </div>
            <p>
                Use lowercase names with letters, digits, underscores or hyphens. Keep secrets out
                of prompts and tasks.
            </p>
            <button id="agent-save" class="primary">Save agent</button>
            <button id="agent-delete">Delete agent</button
            ><label>Task<textarea id="agent-task" maxlength="4000" rows="3"></textarea></label
            ><button id="agent-run">Run saved agent</button>
        </article>`,
    );
    mount(
        'workflows',
        '<small>ORCHESTRATION</small><h1>Workflows</h1><article><h2>Workflow builder</h2><label>Saved workflow<select id="flow-choice"></select></label><label>Workflow name<input id="flow-name" maxlength="40" placeholder="contract-review"></label><p id="flow-roster"></p><div class="row"><select id="flow-member" aria-label="Available agent"></select><button id="flow-add">Append stage</button></div><label>Stages, one per line<textarea rows="5" id="flow-steps" placeholder="analyst&#10;reviewer,editor | success | approve"></textarea></label><p>Use commas to run two agents together. Add | success, | failure or | always to choose when a stage runs. The default is success. Add | approve after the condition to wait for confirmation. Up to six stages share a ten-minute deadline.</p><label>Retries per failed agent<select id="flow-retries"><option value="0">None</option><option value="1">One retry</option></select></label><button id="flow-save" class="primary">Save workflow</button> <button id="flow-delete">Delete workflow</button><label>Task<textarea id="flow-task" rows="3" maxlength="4000"></textarea></label><p>Each stage sends the previous stage’s results to its configured providers. Model calls and retries may incur charges.</p><button id="flow-run">Run saved workflow</button></article>',
    );
    for (const host of ['agents', 'workflows']) {
        const prefix = host === 'agents' ? 'agent' : 'managed';
        mount(
            host,
            '<article><h2>Managed execution</h2><p role="status" id="' +
                prefix +
                '-status"></p><pre id="' +
                prefix +
                '-progress" hidden></pre><button id="' +
                prefix +
                '-approve" hidden>Approve stage</button> <button id="' +
                prefix +
                '-stop" hidden>Stop execution</button></article>',
        );
    }
    const models = {
        openai: ['gpt-4.1-mini', 'gpt-4.1'],
        google: ['gemini-2.5-flash'],
        anthropic: ['claude-sonnet-4-5'],
        vertex: ['gemini-2.5-flash'],
        openrouter: ['openai/gpt-4.1-mini'],
    };
    const byId = (id) => $(id).value.trim();
    function selectProvider(model) {
        const options = models[byId('agent-provider')];
        $('managed-models').replaceChildren(...options.map((v) => new Option(v, v)));
        $('agent-model').value = model ?? options[0];
    }
    $('agent-provider').onchange = () => selectProvider();
    selectProvider();
    let active,
        records = { agents: [], flows: [] },
        signature;
    const toolsets = [[], ['list_dir', 'find_files'], ['list_dir', 'find_files', 'read_file']];
    const prefixes = { agents: 'agent', flows: 'flow' };
    function edit(kind, item) {
        const prefix = prefixes[kind];
        $(prefix + '-name').value = item?.name ?? '';
        $(prefix + '-name').readOnly = Boolean(item);
        if (kind === 'agents') {
            $('agent-enable').value = item?.enabled === false ? 'no' : 'yes';
            $('agent-provider').value = item?.provider ?? 'openai';
            selectProvider(item?.model);
            $('agent-prompt').value = item?.prompt ?? '';
            $('agent-timeout').value = item?.timeout ?? 90;
            $('agent-tools').value = item?.tools.includes('read_file')
                ? '2'
                : item?.tools.length
                  ? '1'
                  : '0';
        } else {
            $('flow-retries').value = item?.retries ?? 0;
            $('flow-steps').value =
                item?.steps
                    .map(
                        (s) =>
                            s.members.join(', ') + ' | ' + s.when + (s.approve ? ' | approve' : ''),
                    )
                    .join('\n') ?? '';
        }
    }
    function stages() {
        const lines = byId('flow-steps')
            .split('\n')
            .filter((s) => s.trim());
        return lines.map((line) => {
            const [names, condition = 'success', approval, ...more] = line
                .split('|')
                .map((s) => s.trim());
            if (more.length || (approval !== undefined && approval !== 'approve'))
                throw Error('Use agent | condition | approve.');
            return {
                members: names.split(',').map((n) => n.trim()),
                when: condition,
                approve: approval === 'approve',
            };
        });
    }
    action('flow-add', () => {
        const name = byId('flow-member');
        if (!name) throw Error('Save an enabled agent first.');
        $('flow-steps').value = [byId('flow-steps'), name].filter(Boolean).join('\n');
    });
    for (const [kind, prefix] of Object.entries(prefixes)) {
        const choice = $(prefix + '-choice');
        const selected = () => {
            if (!choice.value) throw Error('Save or choose a ' + prefix + ' first.');
            return { kind, name: choice.value };
        };
        choice.onchange = async () => {
            const value = choice.value;
            try {
                const item = value ? await request('/agents/get', { kind, name: value }) : null;
                if (choice.value === value) edit(kind, item);
            } catch (error) {
                $('notice').textContent = error.message;
            }
        };
        action(prefix + '-save', async () => {
            const name = byId(prefix + '-name');
            if (!/^[a-z][a-z0-9_-]{0,39}$/.test(name))
                throw Error('Use a lowercase name starting with a letter.');
            if (!choice.value && records[kind].some((r) => r.name === name))
                throw Error('Select the existing record to edit it.');
            const data =
                kind === 'agents'
                    ? {
                          provider: byId('agent-provider'),
                          model: byId('agent-model'),
                          prompt: byId('agent-prompt'),
                          tools: toolsets[+byId('agent-tools')],
                          timeout: +byId('agent-timeout'),
                          enabled: byId('agent-enable') === 'yes',
                      }
                    : { retries: +byId('flow-retries'), steps: stages() };
            await request('/agents/save', { name, kind, ...data });
            await refresh();
            choice.value = name;
            $(prefix + '-name').readOnly = true;
            $('notice').textContent = 'Saved ' + name + '.';
        });
        action(prefix + '-delete', async () => {
            const data = selected();
            if (!confirm('Delete ' + data.name + ' permanently?')) return false;
            await request('/agents/delete', data);
            edit(kind, null);
            await refresh();
            $('notice').textContent = 'Deleted ' + data.name + '.';
        });
        action(prefix + '-run', async () => {
            const data = selected();
            const task = byId(prefix + '-task');
            if (!task) throw Error('Enter a task.');
            if (
                !confirm(
                    'Run the saved configuration for ' +
                        data.name +
                        '? This may incur model charges.',
                )
            )
                return false;
            await request('/agents/run', { ...data, task });
            await refresh();
        });
    }
    for (const id of ['agent', 'managed']) {
        action(id + '-stop', async () => {
            if (active && confirm('Stop this execution?')) {
                await request('/agents/stop', { id: active.id });
                await refresh();
            } else return false;
        });
        action(id + '-approve', async () => {
            if (active?.approval && confirm('Approve ' + active.step + '?')) {
                await request('/agents/approve', { id: active.id, approval: active.approval });
                await refresh();
            } else return false;
        });
    }
    function options(id, entries, first) {
        const target = $(id),
            value = target.value;
        target.replaceChildren(
            ...(first ? [new Option(first, '')] : []),
            ...entries.map(
                (a) => new Option(a.name + (a.enabled === false ? ' · Disabled' : ''), a.name),
            ),
        );
        if (entries.some((a) => a.name === value)) target.value = value;
    }
    return (state) => {
        if (!state.managed) return;
        records = state.managed;
        active = records.active;
        const { agents, flows } = records;
        const next = JSON.stringify([agents, flows]);
        if (signature !== next) {
            signature = next;
            options('agent-choice', agents, 'New agent');
            options('flow-choice', flows, 'New workflow');
            options(
                'flow-member',
                agents.filter((a) => a.enabled),
            );
            $('flow-roster').textContent = agents.length
                ? 'Managed agents · ' +
                  agents.map((a) => a.name + (a.enabled ? '' : ' (disabled)')).join(', ')
                : 'Create an agent on the Agents page first.';
        }
        const row = state.history?.find((r) =>
            active ? r.id === active.id : ['agent', 'workflow'].includes(r.kind),
        );
        for (const id of ['agent', 'managed']) {
            $(id + '-status').textContent = active
                ? active.name +
                  ' · ' +
                  active.step +
                  (active.approval ? ' · Awaiting approval' : ' · Running')
                : row
                  ? row.label + ' · ' + row.status + ' · ' + row.ms + ' ms'
                  : 'No managed executions yet.';
            const progress = active?.progress ?? row?.log;
            $(id + '-progress').hidden = !progress;
            $(id + '-progress').textContent = progress ?? '';
            $(id + '-approve').hidden = !active?.approval;
            $(id + '-stop').hidden = !active;
        }
    };
}
