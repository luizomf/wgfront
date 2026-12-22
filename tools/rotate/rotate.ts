#!/usr/bin/env node
/** Switch a whole WireGuard network to new keys, or leave it exactly as it was. */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
  --window SECONDS     how long hosts wait for the commit (default: 120, at least 60)
  --check              only check the configs and the hosts
  --help               show this help

Exit status: 0 rotated, 1 nothing changed or rolled back, 2 wrong usage,
3 rotated, but some hosts need their new config installed by hand, 4 the
rollback could not be confirmed everywhere: check the hosts it lists.`;

const HELPER = ['sudo', '-n', '/usr/local/sbin/wg-rotate-apply'];
const SSH = [
  'ssh', '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=5',
  // A shared connection would outlive the switch and hide a broken tunnel.
  '-o', 'ControlPath=none',
  '--',
];
// In seconds, like every time in this file.
const CALL_TIMEOUT = 12;
const RETRY_INTERVAL = 1;
// Kept free before the deadline, after which a commit can't be taken back. Long
// enough for the spokes' turn, one call that hangs and another that gets through.
const ROLLBACK_TIME = 25;
const SPOKES_TURN = 8;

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
    window: parseSeconds(values.window, 'window', 60, 1200),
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
function callHelper(
  host: string, local: string | undefined, args: string[], input: string, timeout: number,
): Promise<Answer> {
  const [command, ...rest] = host === local ? [...HELPER, ...args] : [...SSH, host, ...HELPER, ...args];
  return new Promise((resolve) => {
    // Detached: Ctrl-C has to reach only this process, which then rolls back.
    const child = spawn(command, rest, { detached: true });
    const timer = setTimeout(() => {
      // The whole group: a ProxyJump runs as a second ssh. Don't wait for them to die.
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* Already gone, or sudo's. */ }
      resolve({ ok: false, fields: [], error: 'timed out' });
    }, timeout * 1000);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.stdin.on('error', () => {}); // The exit status already tells.
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ ok: false, fields: [], error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        ok: code === 0,
        fields: stdout.split('\n').filter((line) => line.includes('=')).map((line) => {
          const split = line.indexOf('=');
          return [line.slice(0, split), line.slice(split + 1)];
        }),
        error: stderr.trim().split('\n').at(-1) || `exit status ${code}`,
      });
    });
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
const sleep = (seconds: number) => delay(seconds * 1000);

function say(host: string, text: string) {
  console.log(`  ${host.padEnd(16)} ${text}`);
}

async function rotate(options: ReturnType<typeof parseOptions>): Promise<number> {
  let plan = planRotation(readConfigs(options.directory), options);
  const id = randomBytes(4).toString('hex');
  const failed = new Map<string, string>();
  const call = (host: Host, command: string, args: string[] = [], input = '', timeout = CALL_TIMEOUT) =>
    callHelper(host.name, options.local, [command, options.interface, ...args], input, timeout);

  /** Ask every host at once; hosts that don't answer are left out of the result. */
  const askStatus = async () => {
    const answers = await Promise.all(plan.hosts.map(async (host) =>
      [host.name, await call(host, 'status', [id])] as const));
    return new Map(answers.filter(([, answer]) => answer.ok).map(([name, answer]) => [name, toReport(answer)]));
  };

  /**
   * Repeat a request until the host's answer is good, and never past `until`.
   * Each host retries alone, so one that hangs doesn't delay the rest. Returns
   * the hosts that didn't get there, with their last answer.
   */
  const insist = async (
    command: 'commit' | 'revert', hosts: Host[], isGood: (report: Report) => boolean,
    until: number, stop = () => false,
  ) => {
    const missed = new Map<string, Report | undefined>();
    await Promise.all(hosts.map(async (host) => {
      let report: Report | undefined;
      while (now() < until && !stop()) {
        const answer = await call(host, command, [id], '', Math.min(CALL_TIMEOUT, Math.max(until - now(), 0.1)));
        if (answer.ok) report = toReport(answer);
        if (answer.ok && report && isGood(report)) return;
        await sleep(RETRY_INTERVAL);
      }
      missed.set(host.name, report);
    }));
    return missed;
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

  // The others may be reachable only through these tunnels, so these are the
  // first to commit and the last to go back.
  const isOnTheWay = ({ name }: Host) => plan.hubs.includes(name) || name === options.local;
  const isBack = ({ state }: Report) => state === 'none' || state === 'reverted';
  const askedToCommit = new Set<string>();

  const commit = async (hosts: Host[], until: number) => {
    for (const { name } of hosts) askedToCommit.add(name);
    const missed = await insist('commit', hosts, ({ state }) => state === 'committed', until, () => interrupted);
    return [...missed.keys()];
  };

  const rollBack = async (hosts: Host[], until: number) => {
    // Any answer means the request got there. A spoke loses its tunnel by obeying.
    const spokes = hosts.filter((host) => !isOnTheWay(host));
    const unaware = await insist('revert', spokes, () => true, Math.min(now() + SPOKES_TURN, until));
    const told = new Set(spokes.map(({ name }) => name).filter((name) => !unaware.has(name)));
    const missed = await insist('revert', hosts, isBack, until);
    if (missed.size === 0) {
      console.log('Every host is on its old keys.');
      return 1;
    }
    console.log('Rolled back, but check these hosts:');
    for (const [name, report] of missed) {
      if (report?.state === 'committed') say(name, 'kept the new keys');
      else if (!report && askedToCommit.has(name) && !told.has(name)) say(name, 'does not answer, and may have kept the new keys');
      else if (!report) say(name, 'does not answer; it should have gone back alone');
      else say(name, `${report.state}: ${report.reason}`);
    }
    return 4;
  };

  const required = plan.hosts.map(({ name }) => name).filter((name) => plan.required.has(name));
  console.log(`Hubs: ${plan.hubs.join(', ')}. Must succeed: ${required.join(', ')}.`);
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
  const staged = await askStatus();
  for (const { name } of plan.hosts) {
    if (!failed.has(name) && !staged.get(name)?.alive) failed.set(name, 'its worker did not stay up');
  }
  const prepared = plan.hosts;
  if (!dropFailed()) return rollBack(prepared, rollBackUntil);

  // A host left out may have started its worker and lost only the answer. Cancel
  // it without waiting: it may be unreachable, and the others go on.
  void insist('revert', prepared.filter(({ name }) => failed.has(name)), isBack, deadline);

  console.log('Waiting for the switch');
  while (now() < switchAt + 1 && !interrupted) await sleep(0.2);

  // The last status call may take its whole timeout and still leave half to commit.
  const commitUntil = deadline - ROLLBACK_TIME;
  const verifyUntil = switchAt + (commitUntil - CALL_TIMEOUT - switchAt) / 2;
  let problems = findProblems(plan, new Map());
  while (!interrupted) {
    problems = findProblems(plan, await askStatus());
    const hopeless = problems.some(({ blocking, final }) => blocking && final);
    if (problems.length === 0 || hopeless || now() >= verifyUntil) break;
    await sleep(RETRY_INTERVAL);
  }
  for (const { host, text } of problems) say(host, text);
  if (interrupted || problems.some(({ blocking }) => blocking)) {
    console.log(interrupted ? 'Interrupted, rolling back' : 'The new keys do not work everywhere they must, rolling back');
    return rollBack(prepared, rollBackUntil);
  }

  console.log('The new keys work, committing');
  const uncommitted = await commit(plan.hosts.filter(isOnTheWay), commitUntil);
  if (uncommitted.length === 0) {
    uncommitted.push(...await commit(plan.hosts.filter((host) => !isOnTheWay(host)), commitUntil));
  }
  if (interrupted || uncommitted.some((name) => plan.required.has(name))) {
    for (const name of uncommitted) say(name, 'did not confirm the commit');
    console.log(interrupted ? 'Interrupted, rolling back' : 'A required host may not keep the new keys, rolling back');
    return rollBack(prepared, rollBackUntil);
  }

  for (const name of uncommitted) failed.set(name, 'did not confirm the commit');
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

// Exit explicitly: a call that timed out may still be running.
try {
  process.exit(await main());
} catch (error) {
  console.error((error as Error).message);
  if (error instanceof UsageError) console.error('Try --help.');
  process.exit(error instanceof UsageError ? 2 : 1);
}
