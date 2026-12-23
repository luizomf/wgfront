#!/bin/bash
# Runs inside the container: brings the generated files up with wg-quick and
# prints one "name: result" line per question. Configs come in /cfg.
set -u
cp -R /cfg /run/cfg && chmod -R go= /run/cfg
say() { echo "$1: $2"; }
in_ns() { local ns=$1; shift; ip netns exec "$ns" "$@"; }
up() { in_ns "$1" wg-quick up "/run/cfg/$1/wg0.conf" > /run/up.log 2>&1 || { say "$1 up" failed; cat /run/up.log; }; }
rules() { in_ns gateway sh -c '(iptables-save; ip6tables-save) | grep -c "^-A"'; }
route() { if in_ns gateway ip -6 route show default | grep -q up0; then say "$1" kept; else say "$1" lost; fi; }

for ns in laptop desktop gateway provider; do ip netns add "$ns"; ip -n "$ns" link set lo up; done

# Two nodes that only know each other's LAN address.
ip link add lan type bridge && ip link set lan up
for node in 'laptop 192.168.50.10' 'desktop 192.168.50.30'; do
  read -r ns address <<< "$node"
  ip link add "v-$ns" type veth peer name eth0 netns "$ns"
  ip link set "v-$ns" master lan up
  ip -n "$ns" addr add "$address/24" dev eth0
  ip -n "$ns" link set eth0 up
  up "$ns"
done
# WireGuard retries a handshake every 5 seconds, and the first node starts alone.
pair=apart
for _ in $(seq 15); do in_ns laptop ping -c 1 -W 1 10.42.0.2 > /dev/null 2>&1 && pair=connected && break; sleep 0.5; done
say 'lan pair' "$pair"

# A server whose provider announces the IPv6 route, turned into a gateway.
ip link add up0 netns gateway type veth peer name up0 netns provider
in_ns gateway sysctl -qw net.ipv6.conf.up0.accept_ra=1 net.ipv6.conf.all.forwarding=0
in_ns provider sysctl -qw net.ipv6.conf.all.forwarding=1
ip -n provider addr add 2001:db8:1::1/64 dev up0 nodad
ip -n provider link set up0 up; ip -n gateway link set up0 up
printf 'interface up0 { AdvSendAdvert on; MinRtrAdvInterval 3; MaxRtrAdvInterval 4; AdvDefaultLifetime 60; prefix 2001:db8:1::/64 { }; };' > /run/radvd.conf
in_ns provider radvd -C /run/radvd.conf -p /run/radvd.pid
for _ in $(seq 40); do in_ns gateway ip -6 route show default | grep -q up0 && break; sleep 0.5; done
route 'ipv6 route before'
up gateway
route 'ipv6 route after up'

# A firewall reload took one rule away before the tunnel goes down.
say 'rules while up' "$(rules)"
in_ns gateway iptables -D FORWARD -i wg0 -j ACCEPT
in_ns gateway wg-quick down /run/cfg/gateway/wg0.conf > /dev/null 2>&1; say 'down exit' "$?"
say 'rules left' "$(rules)"
say 'forwarding after down' "$(in_ns gateway sysctl -n net.ipv4.ip_forward)"
