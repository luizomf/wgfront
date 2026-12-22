#!/usr/bin/env node
/** Switch a whole WireGuard network to new keys, or leave it exactly as it was. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { dropHosts, findProblems, planRotation, type Host, type Report } from './plan.ts';

const USAGE = `Usage: rotate.ts [options] CONFIG_DIR

CONFIG_DIR holds one HOST.conf per host, all from the same export; HOST is how
ssh reaches it.

  --local HOST         this machine's own config, applied without ssh
  --manual A,B         hosts you will update by hand (phones, Windows)
  --must-succeed A,B   roll everyone back if one of these fails, as with hubs
  --interface NAME     WireGuard interface on every host (default: wg0)
  --lead SECONDS       time to prepare every host before the switch (default: 60)
  --window SECONDS     how long hosts wait for the commit (default: 120)
  --check              only check the configs and the hosts
  --help               show this help

Exit status: 0 rotated, 1 nothing changed or rolled back, 2 wrong usage,
3 rotated, but some hosts need their new config installed by hand.`;

const HELPER = ['sudo', '-n', '/usr/local/sbin/wg-rotate-apply'];
const SSH = [
  'ssh', '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  // A shared connection would outlive the switch and hide a broken tunnel.
  '-o', 'ControlPath=none',
  '--',
];
const CALL_TIMEOUT = 12_000;
const POLL_INTERVAL = 1_000;

interface Answer {
  ok: boolean;
  /** The helper's `key=value` lines, in order. */
  fields: [string, string][];
  error: string;
}

class UsageError extends Error {}

let interrupted = false;

function field(answer: Answer, name: string): string {
  return answer.fields.find(([key]) => key === name)?.[1] ?? '';
}

function parseSeconds(value: string, option: string, minimum: number, maximum: number): number {
  const seconds = Number(value);
  if (!Number.isInteger(seconds) || seconds < minimum || seconds > maximum) {
    throw new UsageError(`--${option} must be between ${minimum} and ${maximum} seconds`);
  }
  return seconds;
}

function parseOptions(argv: string[]) {
  const names = (list: string[]) => list.flatMap((value) => value.split(',')).filter(Boolean);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        local: { type: 'string' },
        manual: { type: 'string', multiple: true, default: [] },
        'must-succeed': { type: 'string', multiple: true, default: [] },
        interface: { type: 'string', default: 'wg0' },
        lead: { type: 'string', default: '60' },
        window: { type: 'string', default: '120' },
        check: { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
  const { values, positionals } = parsed;
  if (!values.help && positionals.length !== 1) throw new UsageError('give exactly one CONFIG_DIR');
  if (!/^[A-Za-z0-9_][A-Za-z0-9_=+.-]{0,14}$/.test(values.interface)) throw new UsageError('invalid --interface');
  return {
    directory: positionals[0],
    local: values.local,
    manual: names(values.manual),
    mustSucceed: names(values['must-succeed']),
    interface: values.interface,
    lead: parseSeconds(values.lead, 'lead', 10, 1200),
    window: parseSeconds(values.window, 'window', 40, 1200),
    check: values.check,
    help: values.help,
  };
}

function readConfigs(directory: string): Map<string, string> {
  const files = readdirSync(directory).filter((file) => file.endsWith('.conf') && !file.startsWith('.')).sort();
  if (files.length === 0) throw new Error(`no .conf files in ${directory}`);
  return new Map(files.map((file) => [basename(file, '.conf'), readFileSync(join(directory, file), 'utf8')]));
}

/** Run the root helper on a host. Never throws: a host that fails is an answer too. */
function callHelper(host: string, local: string | undefined, args: string[], input = ''): Promise<Answer> {
  const [command, ...rest] = host === local ? [...HELPER, ...args] : [...SSH, host, ...HELPER, ...args];
  return new Promise((resolve) => {
    // Detached: Ctrl-C has to reach only this process, which then rolls back.
    const child = spawn(command, rest, { detached: true, timeout: CALL_TIMEOUT, killSignal: 'SIGKILL' });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {}); // The exit status already tells.
    child.on('error', (error) => resolve({ ok: false, fields: [], error: error.message }));
    child.on('close', (code) => resolve({
      ok: code === 0,
      fields: stdout.split('\n').filter((line) => line.includes('=')).map((line) => {
        const split = line.indexOf('=');
        return [line.slice(0, split), line.slice(split + 1)];
      }),
      error: stderr.trim().split('\n').at(-1) || (code === null ? 'timed out' : `exit status ${code}`),
    }));
    child.stdin.end(input);
  });
}

function toReport(answer: Answer): Report {
  return {
    state: field(answer, 'state'),
    reason: field(answer, 'reason'),
    alive: field(answer, 'worker') === 'alive',
    handshakes: new Set(answer.fields.filter(([key]) => key === 'handshake').map(([, value]) => value)),
  };
}

const clock = (epoch: number) => new Date(epoch * 1000).toLocaleTimeString();
const now = () => Date.now() / 1000;

function say(host: string, text: string) {
  console.log(`  ${host.padEnd(16)} ${text}`);
}

async function rotate(options: ReturnType<typeof parseOptions>): Promise<number> {
  let plan = planRotation(readConfigs(options.directory), options);
  const id = randomBytes(4).toString('hex');
  const failed = new Map<string, string>();
  const call = (host: Host, command: string, args: string[] = [], input = '') =>
    callHelper(host.name, options.local, [command, options.interface, ...args], input);

  /** Ask every host at once; hosts that don't answer are left out of the result. */
  const askAll = async (command: 'status' | 'commit' | 'revert', hosts = plan.hosts) => {
    const answers = await Promise.all(hosts.map(async (host) => [host.name, await call(host, command, [id])] as const));
    return new Map(answers.filter(([, answer]) => answer.ok).map(([name, answer]) => [name, toReport(answer)]));
  };

  /** Go on without the hosts that failed to prepare; false when that can't work. */
  const dropFailed = () => {
    try {
      if (interrupted) throw new Error('interrupted');
      plan = dropHosts(plan, [...failed.keys()]);
      return true;
    } catch (error) {
      console.log(`Stopping: ${(error as Error).message}.`);
      return false;
    }
  };

  const rollBack = async (hosts: Host[], until: number) => {
    let pending = hosts;
    let reports = new Map<string, Report>();
    while (pending.length > 0 && now() < until) {
      reports = await askAll('revert', pending);
      pending = pending.filter(({ name }) => !['none', 'reverted'].includes(reports.get(name)?.state ?? ''));
      if (pending.length > 0) await sleep(POLL_INTERVAL);
    }
    for (const { name } of pending) {
      const report = reports.get(name);
      say(name, report ? `${report.state}: ${report.reason}` : 'did not confirm the rollback; check that it went back alone');
    }
    console.log(pending.length > 0 ? 'Rolled back, except for the hosts above.' : 'Every host is on its old keys.');
    return 1;
  };

  console.log(`Hubs: ${plan.hubs.join(', ')}. Must succeed: ${plan.hosts.map(({ name }) => name).filter((name) => plan.required.has(name)).join(', ')}.`);
  console.log('Checking hosts');
  const offsets = new Map<string, number>();
  await Promise.all(plan.hosts.map(async (host) => {
    const start = now();
    const answer = await call(host, 'check');
    if (!answer.ok) failed.set(host.name, answer.error);
    else if (field(answer, 'public_key') === host.publicKey) failed.set(host.name, 'already runs this new key');
    // Each host gets the times on its own clock, so a wrong one doesn't matter.
    else offsets.set(host.name, Number(field(answer, 'epoch')) - (start + now()) / 2);
    say(host.name, failed.get(host.name) ?? 'ok');
  }));
  const everyone = plan.hosts;
  if (!dropFailed()) {
    console.log('Nothing was changed.');
    return 1;
  }
  if (options.check) return failed.size > 0 ? 3 : 0;

  const switchAt = now() + options.lead;
  const deadline = switchAt + options.window;
  const rollBackUntil = deadline + 15; // Long enough to see the hosts that revert alone.
  const onHostClock = (host: Host, time: number) => String(Math.round(time + offsets.get(host.name)!));

  console.log(`Sending the new configs: switch at ${clock(switchAt)}, rollback at ${clock(deadline)} unless confirmed`);
  await Promise.all(plan.hosts.map(async (host) => {
    const answer = await call(host, 'stage', [id, onHostClock(host, switchAt), onHostClock(host, deadline)], host.text);
    if (!answer.ok) failed.set(host.name, answer.error);
    say(host.name, failed.get(host.name) ?? (field(answer, 'mode') === 'swap' ? 'swaps keys in place' : 'restarts the interface'));
  }));
  // Over a new connection, to know that the worker outlived the last one.
  const staged = await askAll('status');
  for (const { name } of plan.hosts) {
    if (!failed.has(name) && !staged.get(name)?.alive) failed.set(name, 'its worker did not stay up');
  }
  const prepared = plan.hosts;
  if (!dropFailed()) return rollBack(prepared, rollBackUntil);

  console.log('Waiting for the switch');
  while (now() < switchAt + 1 && !interrupted) await sleep(200);

  const verifyUntil = switchAt + options.window / 2;
  const commitUntil = switchAt + options.window * 3 / 4;
  let problems = findProblems(plan, new Map());
  while (!interrupted) {
    problems = findProblems(plan, await askAll('status'));
    const hopeless = problems.some(({ blocking, final }) => blocking && final);
    if (problems.length === 0 || hopeless || now() >= verifyUntil) break;
    await sleep(POLL_INTERVAL);
  }
  for (const { host, text } of problems) say(host, text);
  if (interrupted || problems.some(({ blocking }) => blocking)) {
    console.log(interrupted ? 'Interrupted, rolling back' : 'The new keys do not work everywhere they must, rolling back');
    return rollBack(prepared, rollBackUntil);
  }

  console.log('The new keys work, committing');
  let uncommitted = plan.hosts;
  while (uncommitted.length > 0 && now() < commitUntil && !interrupted) {
    const reports = await askAll('commit', uncommitted);
    uncommitted = uncommitted.filter(({ name }) => reports.get(name)?.state !== 'committed');
    if (uncommitted.length > 0) await sleep(POLL_INTERVAL);
  }
  if (uncommitted.some(({ name }) => plan.required.has(name))) {
    for (const { name } of uncommitted) say(name, 'did not confirm the commit');
    console.log('A required host may not keep the new keys, rolling back');
    return rollBack(prepared, rollBackUntil);
  }

  for (const { name } of uncommitted) failed.set(name, 'did not confirm the commit');
  for (const { host, text } of problems) if (!failed.has(host)) failed.set(host, `committed, but ${text}`);
  console.log(`Rotated ${plan.hosts.length - uncommitted.length} of ${everyone.length} automated hosts.`);
  if (failed.size + plan.manual.length > 0) {
    console.log(`These need their file from ${options.directory} installed by hand:`);
    for (const name of plan.manual) say(name, 'manual');
    for (const [name, reason] of failed) say(name, reason);
  }
  return failed.size > 0 ? 3 : 0;
}

async function main(): Promise<number> {
  const options = parseOptions(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  // The first Ctrl-C rolls back; a second one quits, and hosts revert alone.
  process.once('SIGINT', () => { interrupted = true; });
  return rotate(options);
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error((error as Error).message);
  if (error instanceof UsageError) console.error('Try --help.');
  process.exitCode = error instanceof UsageError ? 2 : 1;
}
