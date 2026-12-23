#!/bin/bash
# Runs inside the container: brings the generated files up with wg-quick and
# prints one "name: result" line per question. Configs come in /cfg.
set -u
say() { echo "$1: $2"; }
# Not `ip netns exec` nor `ip -n`: they mount /sys, which rootless Podman refuses.
in_ns() { local ns=$1; shift; nsenter --net="/run/netns/$ns" "$@"; }
# On Ubuntu, AppArmor confines /usr/bin/wg-quick by its path. The copy runs free, as
# on other systems; the last part uses the original.
cp /usr/bin/wg-quick /usr/local/bin/
wg_quick=/usr/local/bin/wg-quick
# One file for every node, because the confined one only reads this folder.
up() {
  install -m 600 "/cfg/$1/wg0.conf" /etc/wireguard/wg0.conf
  in_ns "$1" "$wg_quick" up wg0 > /run/up.log 2>&1 || { say "$1 up" failed; cat /run/up.log; }
}
rules() { in_ns gateway sh -c '(iptables-save; ip6tables-save) | grep -c "^-A"'; }
route() { if in_ns gateway ip -6 route show default | grep -q up0; then say "$1" kept; else say "$1" lost; fi; }

for ns in laptop desktop gateway provider; do ip netns add "$ns"; in_ns "$ns" ip link set lo up; done

# Two nodes that only know each other's LAN address.
ip link add lan type bridge && ip link set lan up
for node in 'laptop 192.168.50.10' 'desktop 192.168.50.30'; do
  read -r ns address <<< "$node"
  ip link add "v-$ns" type veth peer name eth0 netns "$ns"
  ip link set "v-$ns" master lan up
  in_ns "$ns" ip addr add "$address/24" dev eth0
  in_ns "$ns" ip link set eth0 up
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
in_ns provider ip addr add 2001:db8:1::1/64 dev up0 nodad
in_ns provider ip link set up0 up; in_ns gateway ip link set up0 up
printf 'interface up0 { AdvSendAdvert on; MinRtrAdvInterval 3; MaxRtrAdvInterval 4; AdvDefaultLifetime 60; prefix 2001:db8:1::/64 { }; };' > /run/radvd.conf
in_ns provider radvd -C /run/radvd.conf -p /run/radvd.pid
wait_route() { for _ in $(seq 40); do in_ns gateway ip -6 route show default | grep -q up0 && break; sleep 0.25; done; }
wait_route
route 'ipv6 route before'
up gateway
route 'ipv6 route after up'

# A firewall reload took one rule away before the tunnel goes down.
say 'rules while up' "$(rules)"
in_ns gateway iptables -D FORWARD -i wg0 -j ACCEPT
in_ns gateway "$wg_quick" down wg0 > /dev/null 2>&1; say 'down exit' "$?"
say 'rules left' "$(rules)"
say 'forwarding after down' "$(in_ns gateway sysctl -n net.ipv4.ip_forward)"

# The commands in the file's comments, on a server that never had the tunnel.
fresh() {
  in_ns gateway sysctl -qw net.ipv4.ip_forward=0 net.ipv6.conf.all.forwarding=0 net.ipv6.conf.up0.accept_ra=1
  # The kernel never drops a route that already survived once, so get a new one.
  in_ns gateway ip -6 route del default
  wait_route
}
commands() {
  sed -n 's/^#   //p' /cfg/gateway/wg0.conf | sed 's/sudo //' > /run/commands.sh
  in_ns gateway bash /run/commands.sh > /dev/null
}
forwarding() { in_ns gateway sysctl -n net.ipv4.ip_forward net.ipv6.conf.all.forwarding | xargs; }
fresh
commands
say 'forwarding by the commands' "$(forwarding)"
route 'ipv6 route after the commands'
# People run them again, and only a reboot shows what the file lost.
commands
fresh
in_ns gateway sysctl -qp /etc/sysctl.d/99-wgfront.conf
route 'ipv6 route after a repeat and a reboot'

# The distribution's own wg-quick. Where AppArmor blocks its sysctl, the tunnel has
# to come up anyway, with a warning that sends people to the commands.
fresh
wg_quick=/usr/bin/wg-quick
up gateway
say 'rules with the original' "$(rules)"
if grep -q '^AVISO' /run/up.log; then echo '(sysctl is blocked here)' >&2; commands; fi
say 'forwarding with the original' "$(forwarding)"
route 'ipv6 route with the original'
