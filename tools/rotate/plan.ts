/** Pure decisions: which hosts take part, and whether the new keys work. */
import { createPrivateKey, createPublicKey } from 'node:crypto';

export interface PlanOptions {
  manual?: string[];
  mustSucceed?: string[];
  local?: string;
}

interface PeerBlock {
  publicKey: string;
  presharedKey: string;
  hasEndpoint: boolean;
  keepsAlive: boolean;
}

interface ParsedConfig {
  name: string;
  text: string;
  publicKey: string;
  blocks: PeerBlock[];
}

export interface Host {
  name: string;
  /** The new config, exactly as generated. */
  text: string;
  publicKey: string;
  /** Public keys of the switched hosts it can shake hands with: one end must have an Endpoint. */
  peers: string[];
}

export interface Plan {
  /** Hosts the tool switches; the rest of the set is in `manual`. */
  hosts: Host[];
  manual: string[];
  hubs: string[];
  /** If any of these fails, every host goes back to its old config. */
  required: Set<string>;
}

/** What one host says about its own rotation. */
export interface Report {
  state: string;
  reason: string;
  alive: boolean;
  /** New public keys this host has completed a handshake with. */
  handshakes: Set<string>;
}

export interface Problem {
  host: string;
  text: string;
  /** The network cannot keep the new keys while this lasts. */
  blocking: boolean;
  /** Waiting longer will not help. */
  final: boolean;
}

// The name reaches the ssh command line, so it can't look like an option.
const HOST_NAME = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
// 32 bytes in canonical base64.
const KEY = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;
// DER header of an X25519 private key (RFC 8410); the 32 raw bytes follow it.
const X25519_PKCS8_HEADER = Buffer.from('302e020100300506032b656e04220420', 'hex');

export function publicKeyOf(privateKey: string): string {
  if (!KEY.test(privateKey)) throw new Error('invalid key');
  const key = Buffer.concat([X25519_PKCS8_HEADER, Buffer.from(privateKey, 'base64')]);
  const { x } = createPublicKey(createPrivateKey({ key, format: 'der', type: 'pkcs8' })).export({ format: 'jwk' });
  return Buffer.from(x!, 'base64url').toString('base64');
}

// The generator writes this above an Endpoint that only works on the same LAN. Such a
// peer may be asleep or away, so the rotation can't count on reaching it.
const LAN_ENDPOINT = '# Endpoint da rede local';

/** Split a wg-quick config into sections of lowercase keys; repeated keys keep the last value. */
function parseSections(text: string): { name: string; values: Map<string, string> }[] {
  const sections: { name: string; values: Map<string, string> }[] = [];
  for (const rawLine of text.split('\n')) {
    if (rawLine.startsWith(LAN_ENDPOINT)) sections.at(-1)?.values.set('lan', 'yes');
    const line = rawLine.replace(/#.*/, '').trim();
    const header = line.match(/^\[(\w+)\]$/);
    const setting = line.match(/^(\w+)\s*=\s*(.*)$/);
    if (header) sections.push({ name: header[1].toLowerCase(), values: new Map() });
    else if (setting) sections.at(-1)?.values.set(setting[1].toLowerCase(), setting[2]);
  }
  return sections;
}

function parseConfig(name: string, text: string): ParsedConfig {
  if (!HOST_NAME.test(name)) throw new Error(`"${name}" cannot be used as an SSH host name`);
  const sections = parseSections(text);
  const privateKey = sections.find((section) => section.name === 'interface')?.values.get('privatekey') ?? '';
  const blocks = sections.filter((section) => section.name === 'peer').map(({ values }): PeerBlock => ({
    publicKey: values.get('publickey') ?? '',
    presharedKey: values.get('presharedkey') ?? '',
    hasEndpoint: values.has('endpoint') && !values.has('lan'),
    keepsAlive: !['0', 'off'].includes(values.get('persistentkeepalive') ?? 'off'),
  }));
  try {
    return { name, text, publicKey: publicKeyOf(privateKey), blocks };
  } catch {
    throw new Error(`${name}: PrivateKey is missing or is an invalid key`);
  }
}

/** Check that the configs are one complete generation, and decide who takes part. */
export function planRotation(configs: Map<string, string>, options: PlanOptions = {}): Plan {
  const { manual = [], mustSucceed = [], local } = options;
  const chosen = local === undefined ? mustSucceed : [...mustSucceed, local];
  for (const name of [...manual, ...chosen]) {
    if (!configs.has(name)) throw new Error(`there is no ${name}.conf`);
  }

  const parsed = [...configs].map(([name, text]) => parseConfig(name, text));
  const byKey = new Map<string, ParsedConfig>();
  for (const config of parsed) {
    const twin = byKey.get(config.publicKey);
    if (twin) throw new Error(`${twin.name} and ${config.name} have the same private key`);
    byKey.set(config.publicKey, config);
  }

  const hubs = new Set<string>();
  const hosts: Host[] = [];
  for (const { name, text, publicKey, blocks } of parsed) {
    const peers: string[] = [];
    for (const block of blocks) {
      const other = byKey.get(block.publicKey);
      const back = other?.blocks.find((candidate) => candidate.publicKey === publicKey);
      if (!other || !back) {
        throw new Error(`${name} has a peer that no other config matches: ` +
          'the files are from different generations, or one is missing');
      }
      if (block.presharedKey !== back.presharedKey) {
        throw new Error(`${name} and ${other.name} have different preshared keys`);
      }
      if (block.hasEndpoint && !block.keepsAlive) {
        throw new Error(`${name} needs PersistentKeepalive for ${other.name}: ` +
          'without it nothing starts the handshake that confirms the new keys');
      }
      if (block.hasEndpoint) hubs.add(other.name);
      if ((block.hasEndpoint || back.hasEndpoint) && !manual.includes(other.name)) peers.push(other.publicKey);
    }
    if (!manual.includes(name)) hosts.push({ name, text, publicKey, peers });
  }
  if (hubs.size === 0) throw new Error('no peer has an Endpoint, so there is no hub to confirm the new keys');

  const required = new Set([...hubs, ...chosen]);
  for (const name of manual) {
    if (hubs.has(name)) throw new Error(`${name} is a hub: the others cannot switch without it, so it cannot be manual`);
    if (required.has(name)) throw new Error(`${name} cannot be both manual and required`);
  }
  // Dropping nobody still checks that every required host can be confirmed.
  return dropHosts({
    hosts, manual, hubs: parsed.map(({ name }) => name).filter((name) => hubs.has(name)), required,
  }, []);
}

/** The same plan without the hosts that failed to prepare, if it can still work. */
export function dropHosts(plan: Plan, names: string[]): Plan {
  const missing = names.filter((name) => plan.required.has(name));
  if (missing.length > 0) throw new Error(`cannot go on without ${missing.join(', ')}`);
  const dropped = new Set(plan.hosts.filter(({ name }) => names.includes(name)).map(({ publicKey }) => publicKey));
  const hosts = plan.hosts
    .filter(({ publicKey }) => !dropped.has(publicKey))
    .map((host) => ({ ...host, peers: host.peers.filter((key) => !dropped.has(key)) }));
  for (const { name, peers } of hosts) {
    if (plan.required.has(name) && peers.length === 0) {
      throw new Error(`${name} has no automated peer left to confirm its new keys`);
    }
  }
  return { ...plan, hosts };
}

/** Everything still wrong after the switch; an empty list means the new keys work everywhere. */
export function findProblems(plan: Plan, reports: Map<string, Report>): Problem[] {
  const nameOf = new Map(plan.hosts.map(({ name, publicKey }) => [publicKey, name]));
  const problems: Problem[] = [];
  for (const { name, peers } of plan.hosts) {
    const blocking = plan.required.has(name);
    const add = (text: string, final = false) => problems.push({ host: name, text, blocking, final });
    const report = reports.get(name);

    if (!report) add('does not answer');
    else if (['reverted', 'reverting', 'failed', 'none'].includes(report.state)) {
      add(report.reason ? `${report.state}: ${report.reason}` : report.state, true);
    } else if (!report.alive) add('its worker died', true);
    else if (report.state === 'staged') add('has not switched yet');
    else if (!peers.some((key) => report.handshakes.has(key))) add('no handshake with any host');
    else if (blocking) {
      for (const key of peers) {
        const peer = nameOf.get(key)!;
        if (plan.required.has(peer) && !report.handshakes.has(key)) add(`no handshake with ${peer}`);
      }
    }
  }
  return problems;
}
