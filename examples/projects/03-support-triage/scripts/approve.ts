// The operator's side of the approval gate. Runs on the host, never in the
// agent sandbox: it holds the private key.
//
//   node scripts/approve.ts keygen  --operator alice
//   node scripts/approve.ts list
//   node scripts/approve.ts show    <operationId>
//   node scripts/approve.ts approve <operationId> --operator alice --hash <first 12 of the hash shown>
//   node scripts/approve.ts reject  <operationId> --operator alice [--reason text]
//
// `approve` demands the start of the proposal hash that `show` printed, so an
// operator approves the proposal they read — if it was replaced in between,
// the hashes differ and nothing is signed.

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { generateOperatorKey, proposalHash, signDecision } from '../src/approval.ts';
import { Ledger } from '../src/ledger.ts';
import { addressOf } from '../src/mail.ts';
import { config } from '../src/runtime.ts';
import { formatInZone } from '../src/time.ts';
import { printable } from '../src/triage.ts';
import type { BookingProposal, MailMessage } from '../src/types.ts';

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        operator: { type: 'string' },
        hash: { type: 'string' },
        reason: { type: 'string' },
    },
});
const [command, operationId] = positionals;
const c = config();

function fail(message: string): never {
    console.error(message);
    process.exit(1);
}

function operatorName(): string {
    const name = values.operator ?? '';
    if (!/^[a-z0-9._-]{1,40}$/.test(name)) fail('--operator <name> is required (a-z, 0-9, . _ -)');
    return name;
}

function keyFile(name: string): string {
    return join(c.keysDir, `${name}.key`);
}

if (command === 'keygen') {
    const name = operatorName();
    mkdirSync(c.keysDir, { recursive: true, mode: 0o700 });
    if (existsSync(keyFile(name))) fail(`${keyFile(name)} exists; refusing to overwrite`);
    const { privateKeyPem, publicKeyPem } = generateOperatorKey();
    writeFileSync(keyFile(name), privateKeyPem, { mode: 0o600 });
    chmodSync(keyFile(name), 0o600);
    const trusted = existsSync(c.operatorsFile)
        ? JSON.parse(readFileSync(c.operatorsFile, 'utf8'))
        : {};
    trusted[name] = publicKeyPem;
    writeFileSync(c.operatorsFile, JSON.stringify(trusted, null, 2));
    console.log(
        `operator ${name}: private key ${keyFile(name)} (0600), public key added to ${c.operatorsFile}`,
    );
    console.log('restart the gateway to trust the new key');
    process.exit(0);
}

const ledger = new Ledger(c.ledgerFile);

function load(id: string | undefined) {
    if (!id) fail('operationId required');
    const op = ledger.get(id);
    if (!op) fail(`no operation ${id}`);
    const proposal = op.data.proposal as BookingProposal | undefined;
    if (!proposal) fail(`${id} has no proposal (state ${op.state})`);
    return { op, proposal };
}

function describe(id: string): string {
    const { op, proposal } = load(id);
    const m = op.data.message as MailMessage;
    const hash = proposalHash(proposal);
    return [
        `operation   ${op.id}  (state ${op.state})`,
        `request     from ${printable(addressOf(m.from))}: "${printable(m.subject)}"`,
        `summary     ${printable(proposal.summary)}`,
        `when        ${formatInZone(Date.parse(proposal.start), proposal.timeZone)} -> ${formatInZone(Date.parse(proposal.end), proposal.timeZone)} (${proposal.timeZone})`,
        `attendees   ${printable(proposal.attendees.join(', '), 2000)}`,
        `confirm     ${proposal.sendConfirmation ? 'send a confirmation email to the attendees after the booking is verified' : 'no email'}`,
        `expires     ${proposal.expiresAt}`,
        `hash        ${hash}`,
    ].join('\n');
}

switch (command) {
    case 'list': {
        const waiting = ledger.list().filter((o) => o.state === 'awaiting_approval');
        if (waiting.length === 0) console.log('nothing awaits approval');
        for (const o of waiting) console.log(`${describe(o.id)}\n`);
        break;
    }
    case 'show':
        console.log(describe(operationId!));
        break;
    case 'approve':
    case 'reject': {
        const name = operatorName();
        const { op, proposal } = load(operationId);
        if (op.state !== 'awaiting_approval')
            fail(`${op.id} is ${op.state}, not awaiting approval`);
        if (command === 'approve' && Date.parse(proposal.expiresAt) <= Date.now())
            fail(
                `refusing: the proposal expired at ${proposal.expiresAt}; schedule it again for a fresh one.`,
            );
        const hash = proposalHash(proposal);
        if (
            command === 'approve' &&
            (!values.hash || values.hash.length < 12 || !hash.startsWith(values.hash))
        ) {
            fail(
                `refusing: --hash must be at least the first 12 characters of the current proposal hash.\n\n${describe(op.id)}`,
            );
        }
        if (!existsSync(keyFile(name))) fail(`no private key for ${name}; run keygen first`);
        const approval = signDecision(
            proposal,
            command === 'approve' ? 'approve' : 'reject',
            name,
            readFileSync(keyFile(name), 'utf8'),
        );
        ledger.transition(op.id, command === 'approve' ? 'approved' : 'rejected', {
            expectVersion: op.version,
            actor: 'operator',
            patch: {
                approval,
                ...(values.reason ? { rejectionReason: values.reason.slice(0, 500) } : {}),
            },
            reason: `${command} by ${name}`,
        });
        if (command === 'reject') ledger.releaseSlot(op.id);
        console.log(`${command}d ${op.id} as ${name} (hash ${hash.slice(0, 12)}...)`);
        break;
    }
    default:
        fail('usage: approve.ts keygen|list|show|approve|reject ...');
}
ledger.close();
