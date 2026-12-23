/** The generated files on real WireGuard interfaces, in one throwaway container. */
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { generateAllConfigs } from '../../src/lib/config-generator';
import { generateKeyPair } from '../../src/lib/crypto';
import type { NetworkConfig, Peer } from '../../src/lib/types';

const run = promisify(execFile);
const ENGINE = process.env.ENGINE ?? 'podman';
const IMAGE = 'wgfront-config-lab';
const here = fileURLToPath(new URL('.', import.meta.url));

const network: NetworkConfig = {
  usePsk: false, dns: '', subnet: '10.42.0', port: 51820, keepalive: 1, topology: 'mesh', gatewayId: '',
};

async function node(name: string, wgOctet: number, overrides: Partial<Peer>): Promise<Peer> {
  return {
    id: name, name, label: name, lanIp: '', publicEndpointIp: '', wgOctet, role: 'hub', fullTunnel: false,
    dns: null, mtu: null, extraAllowedIPs: [], gatewayId: '', natGateway: false, natInterface: 'eth0',
    keys: await generateKeyPair(), ...overrides,
  };
}

it('connects a LAN pair, keeps the IPv6 route and cleans up its rules', async () => {
  const lan = [
    await node('laptop', 1, { lanIp: '192.168.50.10' }),
    await node('desktop', 2, { lanIp: '192.168.50.30' }),
  ];
  const exit = [
    await node('gateway', 3, { publicEndpointIp: '203.0.113.1', natGateway: true, natInterface: 'up0' }),
    await node('phone', 4, {}),
  ];
  const configs = mkdtempSync(join(tmpdir(), 'config-lab-'));
  try {
    for (const { peerName, content } of [lan, exit].flatMap((peers) => generateAllConfigs(peers, network))) {
      mkdirSync(join(configs, peerName));
      writeFileSync(join(configs, peerName, 'wg0.conf'), content);
    }
    await run(ENGINE, ['build', '-t', IMAGE, '-f', `${here}Containerfile`, here]);
    const { stdout, stderr } = await run(ENGINE, [
      'run', '--rm', '--privileged', '-v', `${configs}:/cfg:ro`, '-v', `${here}lab.sh:/lab.sh:ro`, IMAGE,
      'timeout', '90', 'bash', '/lab.sh',
    ]);
    console.log(stderr);
    expect(stdout.trim().split('\n')).toEqual([
      'lan pair: connected',
      'ipv6 route before: kept',
      'ipv6 route after up: kept',
      'rules while up: 6',
      'down exit: 0',
      'rules left: 0',
      'forwarding after down: 1',
      'forwarding by the commands: 1 1',
      'ipv6 route after the commands: kept',
      'ipv6 route after a repeat and a reboot: kept',
      'rules with the original: 6',
      'forwarding with the original: 1 1',
      'ipv6 route with the original: kept',
    ]);
  } finally {
    rmSync(configs, { recursive: true, force: true });
  }
}, 300_000);
