# DSH setup

[简体中文](setup.zh-CN.md) · [Quickstart](../README.md#dsh-quickstart)

Start DSH once to initialize its profile. Follow the quickstart to launch LiteMem with your embedding settings. In another terminal, install the proactive memory adapter into the DSH Web profile.

```sh
npx github:TideDra/LiteMem setup
```

Restart DSH to load the new bundle. To add the web manager or select a different profile, pass the directory containing the profile's `package.json`.

```sh
npx github:TideDra/LiteMem setup --profile "$HOME/.dsh/profiles/web" --with-manager
```

## What changes

- The default profile is `$DSH_HOME/profiles/web`, falling back to `~/.dsh/profiles/web`. Setup checks that `package.json` contains an array at `dsh.profile.bundles`.
- Setup copies the plugins and their shared TypeScript sources into a versioned directory under the profile's `.litemem/`. The plugins continue to load after the npx cache is cleared.
- It links the selected plugins into `node_modules/@local/`, adds matching `link:` dependencies and appends missing bundle names. The adapter is `@local/dsh-litemem-memory`. The optional manager is `@local/dsh-litemem-manager`.
- Before editing the manifest, setup saves its exact contents to a private backup under `.litemem/` and prints the path. Repeating setup with the same files keeps the manifest intact. An existing manual installation is left untouched and reported as a conflict.

## Service check

Setup checks the running service at `LITEMEM_URL` (default `http://127.0.0.1:1940`). It requests `/v1/health`, then sends the synthetic text `LiteMem setup` to `/v1/embed` in query mode. This can incur a provider request. Setup never stores provider credentials or writes a memory. Keep your embedding configuration in the environment that runs the service. When using a custom service address, provide the same `LITEMEM_URL` to DSH and setup.

Pass `--json` to inspect `service.status`. The command exits successfully if the plugin installation succeeded, even when the service needs attention.

| Status | Meaning |
| --- | --- |
| `ready` | The service generated a query vector. The report includes the model and vector dimension. |
| `unavailable` | Check that the service is running at the configured address. |
| `disabled` | Restart the service with embeddings enabled. |
| `embedding_failed` | Check the service's model, provider URL, credentials and timeout. |

## Roll back

Stop DSH before editing the profile. If you have made no other edits since setup, restore the backup as `package.json`. Otherwise merge just the affected entries from the backup into `dependencies` and `dsh.profile.bundles`. Remove only the symlinks created by setup under `node_modules/@local/`. When reverting to an earlier installation, point those links at the previous `link:` paths from the backup. Restart DSH. Keep older copies under `.litemem/` while any profile link or backup still depends on them.
