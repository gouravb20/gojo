# SSH keys and host keys

How gojo pins one SSH key per Git provider, edits `~/.ssh/config` and records host keys. Every write it makes is inventoried in [SECURITY.md](../../SECURITY.md). The quickstart is in the [README](../../README.md); every reference page is listed in the [index](index.md).

**One SSH key per Git provider.** `gojo setup`, `gojo clone` and `gojo init`
pin GitHub and Azure DevOps to a key each, because they register keys
separately and want different types. A key you already have is used as it is —
nothing is generated when one fits. The first of these that exists wins:

| Provider | Key | Hosts it is offered to |
|---|---|---|
| GitHub | `~/.ssh/id_ed25519_github`, else a key your config names for the host, else `~/.ssh/id_ed25519`, else another ed25519 key you pick | `github.com`, `ssh.github.com` |
| Azure DevOps | `~/.ssh/id_rsa_azure_devops`, else a key your config names for the host, else `~/.ssh/id_rsa`, else another RSA key you pick | `ssh.dev.azure.com`, `vs-ssh.visualstudio.com` |

Only when no suitable key exists does gojo offer to create the dedicated one
(RSA-4096 for Azure DevOps, ed25519 elsewhere). A marked block per provider at
the top of `~/.ssh/config` makes ssh offer each host only its key:

```
# >>> gojo ssh github >>>
Host github.com ssh.github.com
  IdentityFile ~/.ssh/id_ed25519_github
  IdentitiesOnly yes
Host *
# <<< gojo ssh github <<<
```

`IdentityFile` lines add up, so another entry of yours (say `Host *` with your
usual key) would still offer its key to those hosts even with `IdentitiesOnly
yes`. When that happens gojo shows the exact lines — in `~/.ssh/config` or a
file it `Include`s — and, after a yes, edits only that entry: the offending
line is commented out and the key is re-offered to the hosts that still need
it, so your other options keep applying.

```
Host *                          Host * !github.com !ssh.github.com
  IdentityFile ~/.ssh/id_ed25519  IdentityFile ~/.ssh/id_ed25519
```

Both the key and the config entry are asked for on a terminal (default no), and
so is that edit; `--create-ssh-key` answers the first two, `-y` answers none,
and without a terminal gojo creates no key (`ssh-keygen` asks for the
passphrase there) but can add the entry for a key that exists. Your config
below the blocks is kept as it was (backed up once as
`~/.ssh/config.gojo-backup`; a symlinked file is followed), a block that exists
is never rewritten, and a host your own config already gives a key of its own
is left alone. The exclusive-pin edit backs up each file it changes under
`~/.local/share/gojo/ssh-config-backups/` and prints the path. The backup is
kept out of `~/.ssh`, where an `Include` glob would read it. One entry that
offers its key to both GitHub and Azure DevOps gets a single edit that
negates every pinned host. Some entries are reported with their exact lines
but never edited, with or without a terminal: a `Match` block, a `Host` line
that already negates patterns, and an entry inside a conditional `Include`.
An edit that would drop a key created in this same run waits until you have
registered the new key and run again. A reused key must have the type the
provider needs (Azure DevOps: RSA), checked from its public half. Existing
keys are never modified, moved or deleted.
Register each public key with its provider, then run `gojo doctor`. Hosts that
are neither GitHub nor Azure DevOps share `~/.ssh/id_<type>`, and an
environment's `ssh` block (`{"keyType": "rsa", "bits": 4096}` in its
`gojo.json`) sets the key type.
