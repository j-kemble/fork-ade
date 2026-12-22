<!-- Modified by j-kemble, 2026, from Terax (https://github.com/crynta/terax-ai). See CHANGES.md. -->
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/wordmark-dark.svg" />
    <img src="public/brand/wordmark-light.svg" width="520" alt="RunJunction" />
  </picture>
</p>

An open-source, terminal-first, AI-native development environment built on Tauri 2, Rust and React 19: a native PTY backend with a WebGL renderer, a code editor, file explorer, source control, web preview, and an AI side-panel that runs against your own keys or local models.

## Origin and attribution

RunJunction is a modified version of [Terax](https://github.com/crynta/terax-ai), Copyright 2026 Crynta, used under the Apache License 2.0. It is an independent fork: it is not affiliated with, endorsed by, or supported by Crynta or the Terax project. See [NOTICE](NOTICE) and [CHANGES.md](CHANGES.md).

## Build from source

Requirements: stable [Rust](https://rustup.rs), Node 22+, [pnpm](https://pnpm.io), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

```bash
pnpm install
pnpm tauri dev      # development
pnpm tauri build    # production bundle
```

## Checks

```bash
pnpm lint
pnpm check-types
pnpm test
cd src-tauri && cargo clippy --all-targets --locked -- -D warnings
cd src-tauri && cargo test --locked
```

See the [architecture docs](docs/README.md) for details.

## License

Licensed under the [Apache License 2.0](LICENSE).
