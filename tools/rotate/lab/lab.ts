/** A throwaway WireGuard network: four rootless containers that only see each other. */
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { NetworkConfig } from '../../../src/lib/types';
import { generateSet, type PeerOptions } from '../__tests__/fixtures';

const IMAGE = 'wgfront-rotate-lab';

/** Ways to break an ssh call, for `interceptSsh`. */
export const REFUSE = 'echo "lab: connection lost" >&2; exit 255';
export const HANG = 'exec sleep 60';
export const LOSE_ANSWER = '/usr/bin/ssh "$@" >/dev/null; echo "lab: answer lost" >&2; exit 255';
const HOSTS = ['hub1', 'hub2', 'laptop', 'server'] as const;
export type HostName = (typeof HOSTS)[number];

interface Result {
  code: number | null;
  output: string;
}

function podman(args: string[], input = ''): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn('podman', args);
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output: output.trim() }));
    child.stdin.end(input);
  });
}

async function must(args: string[], input?: string): Promise<string> {
  const { code, output } = await podman(args, input);
  if (code !== 0) throw new Error(`podman ${args.join(' ')}\n${output}`);
  return output;
}

export async function buildImage(): Promise<void> {
  const context = fileURLToPath(new URL('..', import.meta.url));
  await must(['build', '--quiet', '--tag', IMAGE, '--file', `${context}/lab/Containerfile`, context]);
}

export async function until(description: string, seconds: number, check: () => Promise<boolean>): Promise<void> {
  const end = Date.now() + seconds * 1000;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out after ${seconds}s waiting until ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

/**
 * hub1 and hub2 are hubs. `laptop` runs the controller and rotates itself with
 * --local. `server` is a full-tunnel spoke that ssh reaches only through the VPN.
 */
export class Lab {
  private readonly name: string;
  private endpoints = new Map<HostName, string>();
  private readonly secrets = new Set<string>();

  private constructor(name: string) {
    this.name = `wgfront-lab-${process.pid}-${name}`;
  }

  static async start(name: string): Promise<Lab> {
    const lab = new Lab(name);
    try {
      await lab.up();
    } catch (error) {
      await lab.stop();
      throw error;
    }
    return lab;
  }

  private async up(): Promise<void> {
    await must(['network', 'create', '--internal', this.name]);
    await Promise.all(HOSTS.map(async (host) => {
      await must(['run', '--detach', '--name', this.container(host), '--hostname', host, '--network', this.name,
        '--cap-add', 'NET_ADMIN', '--security-opt', 'unmask=/proc/sys', '--sysctl', 'net.ipv4.ip_forward=1', IMAGE]);
      this.endpoints.set(host, await must(['inspect', '--format',
        '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', this.container(host)]));
    }));

    const configs = await this.generate();
    await Promise.all(HOSTS.map(async (host) => {
      await this.sh(host, 'umask 077; cat > /etc/wireguard/wg0.conf; wg-quick up wg0', configs.get(host));
    }));
    await this.sh('server', 'iptables -A INPUT -i eth0 -p tcp --dport 22 -j DROP');
    await this.sh('laptop', `umask 077; cat > /home/ops/.ssh/config; chown ops /home/ops/.ssh/config`, [
      `Host hub1\n  HostName ${this.endpoints.get('hub1')}`,
      `Host hub2\n  HostName ${this.endpoints.get('hub2')}`,
      'Host server\n  HostName 10.77.0.4',
      'Host *\n  StrictHostKeyChecking accept-new\n',
    ].join('\n'));
    await this.expectTunnel();
  }

  async stop(): Promise<void> {
    await podman(['rm', '--force', '--time', '0', '--ignore', ...HOSTS.map((host) => this.container(host))]);
    await podman(['network', 'rm', '--force', this.name]);
  }

  container(host: HostName): string {
    return `${this.name}-${host}`;
  }

  /** A new generation of configs for this network, as the site exports it. */
  async generate(network: Partial<NetworkConfig> = {}, peer: PeerOptions = {}): Promise<Map<string, string>> {
    const configs = await generateSet({
      hub1: { ...peer, role: 'hub', publicEndpointIp: this.endpoints.get('hub1') },
      hub2: { ...peer, role: 'hub', publicEndpointIp: this.endpoints.get('hub2') },
      laptop: peer,
      server: { ...peer, fullTunnel: true },
    }, network);
    for (const text of configs.values()) {
      for (const [, secret] of text.matchAll(/^(?:PrivateKey|PresharedKey) = (.*)$/gm)) this.secrets.add(secret);
    }
    return configs;
  }

  /** Run a script as root on a host; throws if it fails. */
  sh(host: HostName, script: string, input?: string): Promise<string> {
    return must(['exec', '--interactive', this.container(host), 'bash', '-euo', 'pipefail', '-c', script], input);
  }

  /** Leave a script running on a host. */
  async background(host: HostName, script: string): Promise<void> {
    await must(['exec', '--detach', this.container(host), 'bash', '-c', script]);
  }

  /** Run a script before the controller's ssh, for some helper commands on one host. */
  async interceptSsh(host: HostName, scripts: Record<string, string>): Promise<void> {
    await this.sh('laptop', 'cat > /usr/local/bin/ssh; chmod 755 /usr/local/bin/ssh', [
      '#!/bin/sh',
      'case "$*" in',
      ...Object.entries(scripts).map(([command, script]) => `*"-- ${host} "*" ${command} "*) ${script} ;;`),
      'esac',
      'exec /usr/bin/ssh "$@"',
      '',
    ].join('\n'));
  }

  /** Run the controller on the laptop with short times. */
  async rotate(configs: Map<string, string>, ...options: string[]): Promise<Result> {
    await this.sh('laptop', 'rm -rf /home/ops/new; install -d -o ops /home/ops/new');
    await Promise.all([...configs].map(([host, text]) =>
      this.sh('laptop', `cat > /home/ops/new/${host}.conf`, text)));
    return podman(['exec', '--user', 'ops', '--env', 'HOME=/home/ops', '--env', 'PATH=/usr/local/bin:/usr/bin:/bin',
      this.container('laptop'), 'node', '/opt/rotate/rotate.ts',
      '--local', 'laptop', '--lead', '10', '--window', '60', ...options, '/home/ops/new']);
  }

  /** The key each host runs, and what identifies its interface and its config on disk. */
  async snapshot() {
    const entries = await Promise.all(HOSTS.map(async (host) => {
      const [key, link, mark, disk] = (await this.sh(host, [
        'wg show wg0 public-key',
        'cat /sys/class/net/wg0/ifindex',
        'wg show wg0 fwmark',
        'echo "$(sha256sum < /etc/wireguard/wg0.conf) $(stat -c "%a %U" /etc/wireguard/wg0.conf)"',
      ].join('\n'))).split('\n');
      return [host, { key, link, mark, disk }] as const;
    }));
    return Object.fromEntries(entries) as Record<HostName, { key: string; link: string; mark: string; disk: string }>;
  }

  /** ssh from the laptop to the server crosses both of their tunnels and hub1's forwarding. */
  async expectTunnel(): Promise<void> {
    await until('the laptop reaches the server and hub2 through the VPN', 25, async () => {
      const tries = await Promise.all(['10.77.0.4', '10.77.0.2'].map((address) => podman(['exec', '--user', 'ops',
        this.container('laptop'), '/usr/bin/ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=2',
        '-o', 'StrictHostKeyChecking=accept-new', address, 'true'])));
      return tries.every(({ code }) => code === 0);
    });
  }

  /** Every worker is done, and neither it nor the controller left key material behind. */
  async expectClean(output: string): Promise<void> {
    await Promise.all(HOSTS.map((host) => until(`the worker on ${host} ends`, 80, async () =>
      (await this.sh(host, 'pgrep -f "[w]g-rotate-apply stage" || true')) === '')));
    const leftovers = await Promise.all(HOSTS.map((host) =>
      this.sh(host, 'find /run/wg-rotate /etc/wireguard -type f ! -path /etc/wireguard/wg0.conf -exec cat {} + 2>/dev/null || true')));
    for (const text of [output, ...leftovers]) {
      for (const secret of this.secrets) {
        if (text.includes(secret)) throw new Error('key material leaked');
      }
    }
  }
}
