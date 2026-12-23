import type { Peer, NetworkConfig, GeneratedConfig } from './types';
import { planPeerRoutes } from './routing';
import { getDnsServers } from './dns';
import { validateMtu } from './mtu';
import { getPairKey, type PairKeys } from './psk';

function peerWgIp(subnet: string, octet: number): string {
  return `${subnet}.${octet}`;
}

function peerWgIp6(octet: number): string {
  return `fd10:100::${octet}`;
}

/**
 * Where `self` looks for `peer`. A LAN address only helps on that LAN, so it is
 * used only when `self` has no public endpoint either: then nobody could start
 * the connection.
 */
function endpointFor(self: Peer, peer: Peer): string {
  return peer.publicEndpointIp || (self.publicEndpointIp ? '' : peer.lanIp);
}

function buildPeerBlock(
  self: Peer,
  peer: Peer,
  network: NetworkConfig,
  allowedIPs: string[],
  presharedKey?: string,
): string {
  const wgIp = peerWgIp(network.subnet, peer.wgOctet);
  const endpoint = endpointFor(self, peer);
  const lines: string[] = [];

  lines.push(`# ${peer.label} - ${peer.publicEndpointIp || peer.lanIp}:${network.port} -> ${wgIp}/32`);
  if (![peer, self].some((node) => node.publicEndpointIp || node.lanIp)) {
    lines.push('# ATENÇÃO: nenhum dos dois tem IP local nem endpoint, então este par não se conecta');
  }
  lines.push('[Peer]');
  lines.push(`PublicKey = ${peer.keys.publicKey}`);
  if (presharedKey !== undefined) lines.push(`PresharedKey = ${presharedKey}`);

  lines.push(`AllowedIPs = ${allowedIPs.join(', ')}`);

  // tools/rotate looks for this comment: a LAN address doesn't make the peer a hub.
  if (endpoint && !peer.publicEndpointIp) lines.push('# Endpoint da rede local: só conecta com os dois na mesma rede');
  if (endpoint) lines.push(`Endpoint = ${endpoint}:${network.port}`);

  lines.push(`PersistentKeepalive = ${network.keepalive}`);
  lines.push('');

  return lines.join('\n');
}

export function generateConfig(
  self: Peer,
  allPeers: Peer[],
  network: NetworkConfig,
  pairKeys: PairKeys = new Map(),
): string {
  validateMtu(self.mtu);
  const routes = planPeerRoutes(self, allPeers, network);
  const selfWgIp = peerWgIp(network.subnet, self.wgOctet);
  const lines: string[] = [];

  lines.push('[Interface]');
  lines.push(`PrivateKey = ${self.keys.privateKey}`);
  lines.push(`ListenPort = ${network.port}`);
  const selfWgIp6 = peerWgIp6(self.wgOctet);
  lines.push(`Address = ${selfWgIp}/24, ${selfWgIp6}/64`);

  const dns = getDnsServers(self, network);
  if (dns.length > 0) lines.push(`DNS = ${dns.join(', ')}`);
  if (self.mtu !== null) lines.push(`MTU = ${self.mtu}`);

  if (self.natGateway) {
    const iface = self.natInterface || 'eth0';
    lines.push('');
    // Stays on after wg-quick down: turning it off would cut Docker, libvirt and
    // any other VPN on the host.
    lines.push('# Habilita o encaminhamento de pacotes (continua ligado depois do down)');
    // AppArmor there lets wg-quick's sysctl write nothing of this. A failing PostUp
    // removes the tunnel, so warn instead.
    const blocked = '|| echo "AVISO: o wg-quick nao conseguiu ligar o encaminhamento. Se ainda nao rodou os comandos do comentario neste arquivo, rode uma vez" >&2';
    // For the reason below, and after a reboot too. It is 2 already when the hook or
    // these same commands ran before.
    const acceptRa = `net/ipv6/conf/${iface}/accept_ra`;
    lines.push('# No Ubuntu 25.10 ou mais novo o AppArmor bloqueia isto: rode antes, uma vez só:');
    lines.push(`#   { case $(sysctl -n ${acceptRa}) in 1|2) echo '${acceptRa}=2';; esac; printf 'net.ipv4.ip_forward=1\\nnet.ipv6.conf.all.forwarding=1\\n'; } | sudo tee /etc/sysctl.d/99-wgfront.conf`);
    lines.push('#   sudo sysctl -p /etc/sysctl.d/99-wgfront.conf');
    lines.push(`PostUp = sysctl -w net.ipv4.ip_forward=1 ${blocked}`);
    // Turning IPv6 forwarding on drops the route a server got by router
    // advertisement (accept_ra=1) at once. 2 keeps it. Slashes, because an
    // interface name may have dots.
    lines.push('# Sem isto, um servidor que recebe a rota IPv6 do provedor (accept_ra=1) a perderia');
    lines.push(`PostUp = [ "$(sysctl -n net.ipv6.conf.all.forwarding)$(sysctl -n ${acceptRa})" != 01 ] || sysctl -w ${acceptRa}=2`);
    lines.push(`PostUp = sysctl -w net.ipv6.conf.all.forwarding=1 ${blocked}`);
    lines.push('');
    lines.push('# Regras de firewall para NAT masquerading (requer iptables e ip6tables)');
    lines.push(`PostUp = iptables -A FORWARD -i %i -j ACCEPT`);
    lines.push(`PostUp = iptables -A FORWARD -o %i -m state --state RELATED,ESTABLISHED -j ACCEPT`);
    lines.push(`PostUp = iptables -t nat -A POSTROUTING -o ${iface} -j MASQUERADE`);
    lines.push(`PostUp = ip6tables -A FORWARD -i %i -j ACCEPT`);
    lines.push(`PostUp = ip6tables -A FORWARD -o %i -m state --state RELATED,ESTABLISHED -j ACCEPT`);
    lines.push(`PostUp = ip6tables -t nat -A POSTROUTING -o ${iface} -j MASQUERADE`);
    lines.push('');
    // wg-quick stops at the first command that fails, and a firewall reload may
    // have removed any of these already.
    lines.push('# Limpeza (quando o WireGuard desliga); || true segue adiante se a regra já saiu');
    lines.push(`PostDown = iptables -D FORWARD -i %i -j ACCEPT || true`);
    lines.push(`PostDown = iptables -D FORWARD -o %i -m state --state RELATED,ESTABLISHED -j ACCEPT || true`);
    lines.push(`PostDown = iptables -t nat -D POSTROUTING -o ${iface} -j MASQUERADE || true`);
    lines.push(`PostDown = ip6tables -D FORWARD -i %i -j ACCEPT || true`);
    lines.push(`PostDown = ip6tables -D FORWARD -o %i -m state --state RELATED,ESTABLISHED -j ACCEPT || true`);
    lines.push(`PostDown = ip6tables -t nat -D POSTROUTING -o ${iface} -j MASQUERADE || true`);
  }

  lines.push('');

  for (const { peer, allowedIPs } of routes) {
    lines.push(buildPeerBlock(self, peer, network, allowedIPs,
      network.usePsk ? getPairKey(pairKeys, self.id, peer.id) : undefined));
  }

  return lines.join('\n');
}

export function generateAllConfigs(
  peers: Peer[],
  network: NetworkConfig,
  pairKeys: PairKeys = new Map(),
): GeneratedConfig[] {
  return peers.map((self) => ({
    peerId: self.id,
    peerName: self.name,
    filename: `${self.name}.conf`,
    content: generateConfig(self, peers, network, pairKeys),
  }));
}

export function generateKeySummary(
  peers: Peer[],
  network: NetworkConfig,
): string {
  const lines: string[] = [];

  for (const peer of peers) {
    const wgIp = peerWgIp(network.subnet, peer.wgOctet);
    lines.push(peer.name);
    lines.push(`  private: ${peer.keys.privateKey}`);
    lines.push(`  public : ${peer.keys.publicKey}`);
    const wgIp6 = peerWgIp6(peer.wgOctet);
    lines.push(`  wg ip  : ${wgIp}/24, ${wgIp6}/64`);
    lines.push('');
  }

  return lines.join('\n');
}
