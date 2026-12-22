import { generateAllConfigs } from '../../../src/lib/config-generator';
import { generateKeyPair } from '../../../src/lib/crypto';
import { reconcilePairKeys } from '../../../src/lib/psk';
import type { NetworkConfig, Peer } from '../../../src/lib/types';

export const network: NetworkConfig = {
  usePsk: true,
  dns: '',
  subnet: '10.77.0',
  port: 51820,
  keepalive: 25,
  topology: 'hub-spoke',
  gatewayId: 'hub1',
};

export type PeerOptions = Partial<Omit<Peer, 'id' | 'name' | 'keys'>>;

/** Configs exactly as the site exports them, with fresh throwaway keys on every call. */
export async function generateSet(
  peers: Record<string, PeerOptions>,
  overrides: Partial<NetworkConfig> = {},
): Promise<Map<string, string>> {
  const settings = { ...network, ...overrides };
  const nodes = await Promise.all(Object.entries(peers).map(async ([name, options], index): Promise<Peer> => ({
    id: name,
    name,
    label: name,
    lanIp: '',
    publicEndpointIp: '',
    wgOctet: index + 1,
    role: 'spoke',
    fullTunnel: false,
    dns: null,
    mtu: null,
    extraAllowedIPs: [],
    gatewayId: '',
    natGateway: false,
    natInterface: '',
    ...options,
    keys: await generateKeyPair(),
  })));
  const configs = generateAllConfigs(nodes, settings, reconcilePairKeys(nodes, settings));
  return new Map(configs.map(({ peerName, content }) => [peerName, content]));
}

/** Two hubs, a laptop and a phone: the smallest network with every kind of host. */
export const smallNetwork: Record<string, PeerOptions> = {
  hub1: { role: 'hub', publicEndpointIp: '192.0.2.1' },
  hub2: { role: 'hub', publicEndpointIp: '192.0.2.2' },
  laptop: {},
  phone: {},
};
