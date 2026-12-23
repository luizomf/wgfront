import { describe, expect, it } from 'vitest';
import { generateKeyPair } from '../../../src/lib/crypto';
import { dropHosts, findProblems, planRotation, publicKeyOf, type Plan, type Report } from '../plan';
import { generateSet, smallNetwork } from './fixtures';

describe('publicKeyOf', () => {
  it('derives the same public key as the generator', async () => {
    const { privateKey, publicKey } = await generateKeyPair();
    expect(publicKeyOf(privateKey)).toBe(publicKey);
  });

  it('rejects malformed keys without repeating them', () => {
    expect(() => publicKeyOf('not-a-key')).toThrow(/^(?!.*not-a-key).*invalid key/);
  });
});

describe('planRotation', () => {
  it('requires hubs, chosen hosts and the local host, and leaves manual hosts out', async () => {
    const configs = await generateSet({ ...smallNetwork, server: {} });
    const plan = planRotation(configs, { manual: ['phone'], mustSucceed: ['server'], local: 'laptop' });
    expect(plan.hosts.map(({ name }) => name)).toEqual(['hub1', 'hub2', 'laptop', 'server']);
    expect(plan.hubs).toEqual(['hub1', 'hub2']);
    expect([...plan.required].sort()).toEqual(['hub1', 'hub2', 'laptop', 'server']);
    expect(plan.manual).toEqual(['phone']);
  });

  it.each(['mesh', 'hybrid', 'hub-spoke'] as const)('accepts what the generator exports for %s', async (topology) => {
    const configs = await generateSet(smallNetwork, { topology });
    expect(planRotation(configs).hubs).toEqual(['hub1', 'hub2']);
  });

  it('rejects configs from two generations', async () => {
    const configs = await generateSet(smallNetwork);
    const older = await generateSet(smallNetwork);
    configs.set('laptop', older.get('laptop')!);
    expect(() => planRotation(configs)).toThrow(/different generations/);
  });

  it('rejects a set with a config missing', async () => {
    const configs = await generateSet(smallNetwork);
    configs.delete('phone');
    expect(() => planRotation(configs)).toThrow(/different generations/);
  });

  it('rejects preshared keys that differ between the two ends', async () => {
    const configs = await generateSet(smallNetwork);
    const other = (await generateSet(smallNetwork)).get('laptop')!.match(/PresharedKey = (.*)/)![1];
    configs.set('laptop', configs.get('laptop')!.replace(/PresharedKey = .*/, `PresharedKey = ${other}`));
    expect(() => planRotation(configs)).toThrow(/different preshared keys/);
  });

  it('rejects two hosts sharing a key', async () => {
    const configs = await generateSet(smallNetwork);
    configs.set('copy', configs.get('laptop')!);
    expect(() => planRotation(configs)).toThrow(/same private key/);
  });

  it('rejects networks where nothing would start a handshake', async () => {
    const configs = await generateSet(smallNetwork, { keepalive: 0 });
    expect(() => planRotation(configs)).toThrow(/PersistentKeepalive/);
  });

  it('does not count on a peer known only by its LAN address', async () => {
    const configs = await generateSet({
      hub1: smallNetwork.hub1, laptop: { lanIp: '192.168.50.10' }, desktop: { lanIp: '192.168.50.30' },
    }, { topology: 'mesh' });
    expect(configs.get('laptop')).toContain('Endpoint = 192.168.50.30');
    expect(planRotation(configs).hubs).toEqual(['hub1']);
    expect(planRotation(configs, { manual: ['laptop'] }).manual).toEqual(['laptop']);
  });

  it('rejects a network without hubs', async () => {
    const configs = await generateSet({ a: {}, b: {} }, { topology: 'mesh' });
    expect(() => planRotation(configs)).toThrow(/Endpoint/);
  });

  it('rejects a hub that no automated host could confirm', async () => {
    const configs = await generateSet({ hub1: smallNetwork.hub1, phone: {} });
    expect(() => planRotation(configs, { manual: ['phone'] })).toThrow(/hub1.*confirm/);
  });

  it.each([
    [{ manual: ['hub1'] }, /hub1.*hub/],
    [{ manual: ['typo'] }, /typo/],
    [{ mustSucceed: ['typo'] }, /typo/],
    [{ local: 'typo' }, /typo/],
    [{ manual: ['laptop'], mustSucceed: ['laptop'] }, /laptop.*manual/],
  ])('rejects contradictory options %o', async (options, message) => {
    const configs = await generateSet(smallNetwork);
    expect(() => planRotation(configs, options)).toThrow(message);
  });

  it('rejects names ssh would read as options', async () => {
    const configs = await generateSet(smallNetwork);
    configs.set('-oProxyCommand=id', configs.get('laptop')!);
    configs.delete('laptop');
    expect(() => planRotation(configs)).toThrow(/host name/);
  });

  it('never puts key material in an error', async () => {
    const configs = await generateSet(smallNetwork);
    const secret = configs.get('laptop')!.match(/PrivateKey = (.*)/)![1];
    configs.set('laptop', configs.get('laptop')!.replace(secret, `${secret}x`));
    expect(() => planRotation(configs)).toThrow(new RegExp(`^(?!.*${secret.slice(0, 10).replace(/[+/]/g, '.')})`));
  });
});

describe('dropHosts', () => {
  it('goes on without a failed spoke, and stops expecting to hear from it', async () => {
    const plan = planRotation(await generateSet(smallNetwork));
    const laptop = plan.hosts.find(({ name }) => name === 'laptop')!.publicKey;
    const rest = dropHosts(plan, ['laptop']);
    expect(rest.hosts.map(({ name }) => name)).toEqual(['hub1', 'hub2', 'phone']);
    expect(rest.hosts.flatMap(({ peers }) => peers)).not.toContain(laptop);
  });

  it('refuses to go on without a required host', async () => {
    const plan = planRotation(await generateSet(smallNetwork));
    expect(() => dropHosts(plan, ['laptop', 'hub2'])).toThrow(/hub2/);
  });

  it('refuses to go on when nobody is left to confirm the hub', async () => {
    const plan = planRotation(await generateSet({ hub1: smallNetwork.hub1, laptop: {} }));
    expect(() => dropHosts(plan, ['laptop'])).toThrow(/hub1.*confirm/);
  });
});

describe('findProblems', () => {
  /** Every host switched, with a handshake for each peer in its config. */
  function healthy(plan: Plan): Map<string, Report> {
    return new Map(plan.hosts.map(({ name, peers }) => [
      name,
      { state: 'switched', reason: '', alive: true, handshakes: new Set(peers) },
    ]));
  }

  async function setup() {
    const plan = planRotation(await generateSet(smallNetwork), { manual: ['phone'] });
    const key = (name: string) => plan.hosts.find((host) => host.name === name)!.publicKey;
    return { plan, key, reports: healthy(plan) };
  }

  it('finds nothing on a healthy network', async () => {
    const { plan, reports } = await setup();
    expect(findProblems(plan, reports)).toEqual([]);
  });

  it('reports a required pair without a handshake as worth waiting for', async () => {
    const { plan, key, reports } = await setup();
    reports.get('hub1')!.handshakes.delete(key('hub2'));
    expect(findProblems(plan, reports)).toEqual([
      { host: 'hub1', text: 'no handshake with hub2', blocking: true, final: false },
    ]);
  });

  it('does not let a failing spoke block the others', async () => {
    const { plan, key, reports } = await setup();
    reports.delete('laptop');
    reports.get('hub1')!.handshakes.delete(key('laptop'));
    reports.get('hub2')!.handshakes.delete(key('laptop'));
    expect(findProblems(plan, reports)).toEqual([
      { host: 'laptop', text: 'does not answer', blocking: false, final: false },
    ]);
  });

  it('requires a lone hub to hear from at least one host', async () => {
    const plan = planRotation(await generateSet({ hub1: smallNetwork.hub1, laptop: {}, server: {} }));
    const reports = healthy(plan);
    reports.get('hub1')!.handshakes.clear();
    expect(findProblems(plan, reports)).toContainEqual(
      { host: 'hub1', text: 'no handshake with any host', blocking: true, final: false },
    );
  });

  it.each([
    [{ state: 'reverted', reason: 'could not apply the new config' }, 'reverted: could not apply the new config'],
    [{ alive: false }, 'its worker died'],
  ])('gives up at once on a required host that cannot recover: %o', async (change, text) => {
    const { plan, reports } = await setup();
    Object.assign(reports.get('hub2')!, change);
    expect(findProblems(plan, reports)).toContainEqual({ host: 'hub2', text, blocking: true, final: true });
  });
});
