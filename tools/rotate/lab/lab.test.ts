import { createHash } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { publicKeyOf } from '../plan';
import { closeStore, HANG, Lab, LOSE_ANSWER, openStore, REFUSE, until, type HostName } from './lab';

const keyIn = (config: string) => publicKeyOf(config.match(/^PrivateKey = (.*)$/m)![1]);
const diskOf = (config: string) => `${createHash('sha256').update(config).digest('hex')}  - 600 root`;

/** Each scenario gets its own network, so they can all run at once (describe blocks would take turns). */
function scenario(name: string, test: (lab: Lab) => Promise<void>) {
  it.concurrent(name, async () => {
    const lab = await Lab.start(name.replace(/\W+/g, '-').toLowerCase());
    try {
      await test(lab);
    } finally {
      await lab.stop();
    }
  }, 180_000);
}

beforeAll(openStore, 300_000);
afterAll(closeStore, 60_000);

scenario('swaps the keys without restarting any interface', async (lab) => {
  const before = await lab.snapshot();
  const configs = await lab.generate();
  const { code, output } = await lab.rotate(configs);
  expect(code, output).toBe(0);
  const after = await lab.snapshot();
  for (const [host, { key, link, mark, disk }] of Object.entries(after)) {
    expect(key).toBe(keyIn(configs.get(host)!));
    expect(disk).toBe(diskOf(configs.get(host)!));
    expect({ link, mark }).toEqual({ link: before[host as HostName].link, mark: before[host as HostName].mark });
  }
  // What keeps the full tunnel from swallowing its own encrypted packets.
  expect(after.server.mark).toBe('0xca6c');
  await lab.expectTunnel();
  await lab.expectClean(output);
  expect(await lab.snapshot()).toEqual(after);
});

scenario('restarts the interfaces when more than the keys changed', async (lab) => {
  const before = await lab.snapshot();
  const configs = await lab.generate({}, { mtu: 1380 });
  const { code, output } = await lab.rotate(configs);
  expect(code, output).toBe(0);
  const after = await lab.snapshot();
  for (const [host, { key, link, disk }] of Object.entries(after)) {
    expect(key).toBe(keyIn(configs.get(host)!));
    expect(disk).toBe(diskOf(configs.get(host)!));
    expect(link).not.toBe(before[host as HostName].link);
  }
  expect(await lab.sh('server', 'cat /sys/class/net/wg0/mtu')).toBe('1380');
  await lab.expectTunnel();
  await lab.expectClean(output);
});

scenario('goes on without a spoke that fails, and lists it', async (lab) => {
  const before = await lab.snapshot();
  // The server drops off the network as soon as it switches.
  await lab.background('server', `until [ "$(wg show wg0 public-key)" != "${before.server.key}" ]; do sleep 0.1; done
    iptables -I OUTPUT -o eth0 -j DROP`);
  const configs = await lab.generate();
  const { code, output } = await lab.rotate(configs);
  expect(code, output).toBe(3);
  expect(output).toMatch(/installed by hand:\n\s+server /);
  await lab.expectClean(output);
  const after = await lab.snapshot();
  for (const host of ['hub1', 'hub2', 'laptop'] as const) expect(after[host].key).toBe(keyIn(configs.get(host)!));
  expect(after.server).toEqual(before.server);
});

/** Same keys, same files, same permissions, and the old tunnel carries traffic again. */
async function expectRestored(lab: Lab, before: Awaited<ReturnType<Lab['snapshot']>>, sameLinks = true) {
  const after = await lab.snapshot();
  for (const [host, { key, link, mark, disk }] of Object.entries(after)) {
    const { link: oldLink, ...old } = before[host as HostName];
    expect({ key, mark, disk }, host).toEqual(old);
    if (sameLinks) expect(link, host).toBe(oldLink);
  }
  await lab.expectTunnel();
}

scenario('cancels a spoke it leaves out because its answer got lost', async (lab) => {
  const before = await lab.snapshot();
  await lab.interceptSsh('server', { stage: LOSE_ANSWER });
  const { code, output } = await lab.rotate(await lab.generate());
  expect(code, output).toBe(3);
  expect(output).toMatch(/installed by hand:\n\s+server +lab: answer lost/);
  expect(await lab.sh('server', 'cat /run/wg-rotate/wg0/reason')).toBe('cancelled before the switch');
  expect((await lab.snapshot()).server).toEqual(before.server);
  await lab.expectClean(output);
});

scenario('reverts everyone when a hub does not come back', async (lab) => {
  const before = await lab.snapshot();
  await lab.sh('hub2', 'iptables -A INPUT -i eth0 -p udp --dport 51820 -j DROP; iptables -A OUTPUT -o eth0 -p udp -j DROP');
  const { code, output } = await lab.rotate(await lab.generate());
  expect(code, output).toBe(1);
  expect(output).toMatch(/hub2 +no handshake with any host/);
  await lab.sh('hub2', 'iptables -F');
  await expectRestored(lab, before);
  await lab.expectClean(output);
});

scenario('reverts everyone when one host fails halfway through its switch', async (lab) => {
  const before = await lab.snapshot();
  const configs = await lab.generate({}, { mtu: 1380 });
  // By the time PostUp runs, the old interface is gone and the new one is up.
  configs.set('hub2', configs.get('hub2')!.replace('MTU = 1380', 'MTU = 1380\nPostUp = false'));
  const { code, output } = await lab.rotate(configs);
  expect(code, output).toBe(1);
  expect(output).toMatch(/hub2 +revert\w+: could not apply the new config/);
  await expectRestored(lab, before, false);
  await lab.expectClean(output);
});

scenario('reverts everyone when a hub cannot take its old interface down', async (lab) => {
  await lab.sh('hub1', "sed -i '/^ListenPort/a PreDown = false' /etc/wireguard/wg0.conf");
  const before = await lab.snapshot();
  const { code, output } = await lab.rotate(await lab.generate({}, { mtu: 1380 }));
  expect(code, output).toBe(1);
  expect(output).toMatch(/hub1 +revert\w+: could not apply the new config/);
  expect((await lab.snapshot()).hub1).toEqual(before.hub1);
  await expectRestored(lab, before, false);
  await lab.expectClean(output);
});

scenario('reverts by itself when the controller dies after the switch', async (lab) => {
  const before = await lab.snapshot();
  const configs = await lab.generate();
  // The controller waits a second after the switch, so this always comes before the commit.
  await lab.background('laptop', `until [ "$(wg show wg0 public-key)" != "${before.laptop.key}" ]; do sleep 0.1; done
    pkill -KILL -f '[r]otate.ts'`);
  const { code, output } = await lab.rotate(configs);
  expect(code, output).toBe(137);
  await until('every host switches', 5, async () =>
    Object.entries(await lab.snapshot()).every(([host, { key }]) => key === keyIn(configs.get(host)!)));
  // Until the commit, a reboot would also bring the old keys back.
  const switched = await lab.snapshot();
  for (const [host, { disk }] of Object.entries(switched)) expect(disk).toBe(before[host as HostName].disk);
  await lab.expectClean(output);
  await expectRestored(lab, before);
});

scenario('takes the commit back when a hub never gets it', async (lab) => {
  const before = await lab.snapshot();
  await lab.interceptSsh('hub2', { commit: HANG });
  const { code, output } = await lab.rotate(await lab.generate());
  expect(code, output).toBe(1);
  expect(output).toMatch(/hub2 +did not confirm the commit/);
  await expectRestored(lab, before);
  await lab.expectClean(output);
});

scenario('takes the commit back on Ctrl-C, even from a host behind the VPN', async (lab) => {
  const before = await lab.snapshot();
  // The server is the last to commit. Its slow revert has to arrive while the
  // tunnels it goes through, the laptop's and hub1's, still have the new keys.
  await lab.interceptSsh('server', {
    commit: `answer=$(/usr/bin/ssh "$@"); echo "$answer"
      case $answer in *state=committed*) pkill -INT -f '[r]otate.ts' ;; esac; exit`,
    revert: 'sleep 3',
  });
  const { code, output } = await lab.rotate(await lab.generate());
  expect(code, output).toBe(1);
  expect(output).toContain('Interrupted, rolling back');
  await expectRestored(lab, before);
  await lab.expectClean(output);
});

scenario('switches nobody when a hub cannot prepare', async (lab) => {
  const before = await lab.snapshot();
  await lab.interceptSsh('hub2', { stage: REFUSE });
  const { code, output } = await lab.rotate(await lab.generate());
  expect(code, output).toBe(1);
  expect(output).toMatch(/hub2 +lab: connection lost/);
  await expectRestored(lab, before);
  await lab.expectClean(output);

  // A host whose tunnel isn't the one in its file has nothing safe to go back to.
  await lab.sh('hub1', 'wg set wg0 private-key <(wg genkey)');
  const refused = await lab.rotate(await lab.generate());
  expect(refused.code, refused.output).toBe(1);
  expect(refused.output).toMatch(/hub1 +wg0 is running a key that is not in/);
  expect(refused.output).toContain('Nothing was changed');
});
