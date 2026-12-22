# Rotate the keys of a live network

An advanced, optional tool. It takes the configs exported by the site and
installs them on every host at once. If the new keys don't work where they must,
every host goes back to its old config by itself.

The site doesn't use it, and it is not part of the exported ZIP.

## What you need

- **Hosts:** Linux or macOS, with SSH access, `sudo` and a running `wg-quick`
  interface whose config is in `/etc/wireguard` (or Homebrew's
  `etc/wireguard`).
- **Your machine:** this repository, and Node.js 22.18 or newer from
  [nodejs.org](https://nodejs.org) or a version manager. Some Linux packages,
  such as Ubuntu 26.04's, are built without TypeScript support and can't run it.
- **SSH names:** each `NAME.conf` goes to the host that `ssh NAME` reaches,
  without asking for a password. Name the nodes on the site after your SSH
  aliases.

Phones and Windows machines can take part in the network, but not in the
automatic rotation: list them in `--manual`.

## Prepare each host once

Every host needs the root helper `wg-rotate-apply`, and permission to run it
without a password. From this directory:

```sh
HOST=my-server

ssh "$HOST" 'cat > wg-rotate-apply' < wg-rotate-apply
ssh -t "$HOST" '
  echo "$(id -un) ALL=(root) NOPASSWD: /usr/local/sbin/wg-rotate-apply" > wg-rotate.sudoers &&
  sudo visudo -cf wg-rotate.sudoers &&
  sudo install -d /usr/local/sbin &&
  sudo install -o root -m 755 wg-rotate-apply /usr/local/sbin/wg-rotate-apply &&
  sudo install -o root -m 440 wg-rotate.sudoers /etc/sudoers.d/wg-rotate-apply &&
  rm wg-rotate-apply wg-rotate.sudoers'
```

> **This makes the account root-equivalent.** The helper installs WireGuard
> configs, and a config can run any command as root through `PostUp`. Whoever
> can log in as that account, or steal its SSH key, can become root without a
> password. If you don't accept that, rotate by hand. To undo it, delete both
> files from `/usr/local/sbin` and `/etc/sudoers.d`.

## Rotate

Import your structure on the site (that creates new keys), export the ZIP, and
extract it where only you can read it:

```sh
(umask 077 && unzip -d new-keys wireguard-configs.zip)

# Look, but don't touch
node rotate.ts --check --local my-laptop --manual my-phone new-keys

# Rotate
node rotate.ts --local my-laptop --manual my-phone new-keys
```

`--local` names the machine you are running it on, if it is part of the network;
it needs the helper too. `node rotate.ts --help` lists every option. When you
finish, delete `new-keys`: it holds every private key of your network.

If the network changed too (a new MTU, a new route), the tool restarts the
interface on the hosts it affects. If only the keys changed, it swaps them in
place and the interface stays up.

## Commit or revert

1. **Check.** The configs must be one complete generation: every peer matches
   another file, with the same preshared key at both ends. Every host must be
   running the key it has on disk, because that file is what a rollback restores.
2. **Stage.** While the old network still works, each host gets its new config
   and starts a worker that waits for the time of the switch.
3. **Switch.** All workers switch at the same moment, without SSH. That is why
   hosts you only reach through the VPN can take part.
4. **Verify.** Some hosts are _required_: every hub (any host that others reach
   through an `Endpoint`), the `--local` one, and those in `--must-succeed`.
   They must answer, and complete a handshake with each other using the new
   keys. A lone hub needs a handshake with at least one host.
5. **Commit or revert.** If they do, every host writes the new config to disk,
   the hubs first. If not, every host goes back, the hubs last, because others
   may be reachable only through them. A host that doesn't hear the decision by
   the deadline goes back alone.

Other hosts never block the rotation. One that fails keeps its old keys, so the
VPN no longer reaches it: put hosts you have no other way into in
`--must-succeed`. The failed ones are listed at the end, and you install their
files by hand:

```sh
sudo wg-quick down wg0
sudo install -m 600 my-host.conf /etc/wireguard/wg0.conf
sudo wg-quick up wg0
```

After a rollback, fix the cause and run the same command again: the same files
still work.

## Limits

- **Keep another way in.** The tool lowers the risk of locking yourself out; it
  can't remove it. Have LAN, public SSH or a console for the hubs.
- **The commit is not instantaneous.** If your machine dies in the second it
  takes to tell every host, some may keep the new keys while the others go back.
  Losing a hub during the commit is handled: the others are told to revert.
  They can, until the deadline, so a new rotation has to wait for it.
- **A host that has committed** needs to hear that it must go back. If one can't
  be reached in those seconds, it keeps the new keys, and the tool names it.
- **Losing power** within seconds of the commit can bring a host back with its
  old config.
- **Hosts that sleep** through the switch keep their old keys, and are listed.
- **Failed `PostUp`.** When one fails, `wg-quick` removes the interface but does
  not undo the `PostUp` commands that ran before it, such as firewall rules.
- **Changes made only at runtime** (`wg set`) are lost, in a commit or a
  rollback.
- **`SaveConfig = true`** is refused, because it would overwrite the config on
  disk. So is a config that is a symbolic link, because the commit replaces it.
- **On macOS, whoever owns Homebrew** can change the `wg-quick` that the helper
  runs as root. If that isn't the account in the sudoers rule, it gets root too.
- **macOS is supported, but not covered by the tests.** They run the helper with
  the bash version macOS ships, on Linux. Try it on one Mac first.

On each host, `/var/run/wg-rotate/wg0/log` (root only) says what happened. Both
configs wait in `/etc/wireguard/.rotate-wg0`, protected like the real one, and
are deleted when the rotation ends. If the host reboots in the middle, they stay
there until the next rotation.

## Tests

```sh
npm test             # decisions: what takes part, what counts as working
npm run test:rotate  # real rotations, about two minutes
```

The second one needs Linux with rootless Podman and the WireGuard kernel module.
Each scenario runs in its own network of containers, with throwaway keys; it
never touches the interfaces of the machine it runs on.

The containers and their image live in memory (`/dev/shm`, up to 1.5 GB) and are
gone when it ends, so the image is built every time. While you work, run only the
scenario you need, and all of them once at the end:

```sh
npm run test:rotate -- -t 'hub cannot prepare'
```
