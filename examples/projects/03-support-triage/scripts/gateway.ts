// Starts the policy gateway in front of the mail and calendar APIs.
//
//   node scripts/gateway.ts [--port 8790] [--host 127.0.0.1]
//
// Environment: MAIL_API_BASE_URL, CALENDAR_API_BASE_URL (default
// http://127.0.0.1:8787), DESK_LEDGER, DESK_OPERATORS, DESK_POLICY.
//
// The sandbox reaches it at http://host.containers.internal:<port>; on Linux
// with rootless podman that needs --host 0.0.0.0 or the podman bridge address.
// Bind beyond 127.0.0.1 only on a trusted machine.

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseArgs } from 'node:util';
import { createGateway } from '../src/gateway.ts';
import { Ledger } from '../src/ledger.ts';
import { apis, config, exchangeLine, trustedOperators } from '../src/runtime.ts';

const { values } = parseArgs({
    options: {
        port: { type: 'string', default: '8790' },
        host: { type: 'string', default: '127.0.0.1' },
    },
});

const c = config();
mkdirSync(dirname(c.ledgerFile), { recursive: true });
const ledger = new Ledger(c.ledgerFile);
const operators = trustedOperators(c.operatorsFile);
const { mail, calendar } = apis(c, (e) => console.log(`  upstream ${exchangeLine(e)}`));
const server = createGateway({
    ledger,
    mail,
    calendar,
    policy: c.policy,
    trustedOperators: operators,
    log: (line) => console.log(line),
});
server.listen(Number(values.port), values.host, () => {
    console.log(
        `gateway on http://${values.host}:${values.port} -> mail ${c.mailBaseUrl}, calendar ${c.calendarBaseUrl}; ` +
            `ledger ${c.ledgerFile}; ${Object.keys(operators).length} trusted operator key(s)`,
    );
});
const stop = () => server.close(() => (ledger.close(), process.exit(0)));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
