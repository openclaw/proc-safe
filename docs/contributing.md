# Development

See the [contribution guide](https://github.com/openclaw/proc-safe/blob/main/CONTRIBUTING.md)
for build commands and [native architecture](native.md) for platform mechanisms.
Give each capability its own TypeScript subpath and Rust module. Imports must
work on every platform without initializing the addon.
