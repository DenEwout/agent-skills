# panel-toggle

The `<plugin>.toggle` action of my herdr side panels (journal, bkt-pr-reviews, stacks) as one small native
binary. It does what `toggle()` in each plugin's `herdr.ts` does: open the panel, focus it, or close it.

Why: a toggle in Node spends about 0.1 s starting Node before it can ask herdr anything. This starts in a
few milliseconds, so the pane appears that much sooner. The panels themselves still run in Node.

## How the plugins use it

Each plugin's manifest runs `sh toggle.sh` for its toggle action. That script runs
`../panel-toggle/target/release/panel-toggle` when it exists and falls back to `node <entry>.ts --toggle`
when it doesn't, so a machine without Rust loses nothing but the speed.

The manifests have a `[[build]]` step, `sh ../panel-toggle/build.sh`, which builds the binary on install when
it finds cargo (on PATH, in `~/.cargo/bin`, or through mise). It never fails the install. To build by hand:

```sh
sh herdr-plugins/panel-toggle/build.sh
```

No dependencies, so it builds offline in a few seconds.

## Arguments

```
panel-toggle --plugin ID --width N --width-range MIN:MAX --env-prev NAME [--env-cwd NAME]
```

| Argument | Meaning |
|---|---|
| `--plugin` | plugin id: owner of the pane, name in the shared registry, prefix of request ids |
| `--width` | panel width in columns when `config.toml` has none |
| `--width-range` | the widths the plugin accepts from `width = N` in its `config.toml` |
| `--env-prev` | env var that tells the panel which pane to go back to |
| `--env-cwd` | env var that tells the panel the workspace folder; left out, it isn't passed |

Everything else comes from the environment herdr gives a plugin action (`HERDR_SOCKET_PATH`,
`HERDR_PLUGIN_CONTEXT_JSON`, `HERDR_PLUGIN_STATE_DIR`, `HERDR_PLUGIN_CONFIG_DIR`). It reads and writes the
same files as `herdr.ts`: `<state>/panels.json`, `<state>/panel.log` and
`~/.local/state/herdr-panels/<tab id>.json`.

## Keeping it in step with herdr.ts

`herdr.ts` stays the reference and the fallback. A change to `toggle()`, `place()` or `resize()` there has to
be made here too. `test/parity.test.ts` checks that: it runs the Node toggle and this binary against a fake
herdr and compares the requests they send and the files they write.

```sh
cargo test                                                   # the layout rules, JSON, arguments
node --test herdr-plugins/panel-toggle/test/parity.test.ts   # against the Node toggle (needs the binary)
```
