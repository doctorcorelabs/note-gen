"""Check the host's pinned npm dependency and fork plugin protocol version.

Legs: (1) the installed @notegen/plugin-api package version matches the
host dependency; (2) the package metadata matches its exported protocol
version; (3) the fork-owned TypeScript constant FORK_PLUGIN_API_VERSION
(src/lib/plugins/plugin-api-version.ts, DA-14-N13, F8 section 7.5)
matches the exported protocol version. The Rust host file
src-tauri/src/plugins.rs is deliberately NOT a leg: it does not ship in
the web build, so checking it proves nothing about the web build.
"""
from argparse import ArgumentParser
from pathlib import Path
import json
import re

parser = ArgumentParser(description=__doc__)
parser.add_argument(
    '--sdk', type=Path,
    help='Check a reviewed SDK checkout instead of the installed npm package',
)
args = parser.parse_args()
host = Path(__file__).resolve().parents[1]
dependency = json.loads((host / 'package.json').read_text())['dependencies']['@notegen/plugin-api']
if args.sdk:
    # Keep the SDK repository's Host contract parity workflow compatible.
    package = args.sdk.resolve() / 'packages/plugin-api'
    contract = package / 'src/index.ts'
else:
    package = host / 'node_modules/@notegen/plugin-api'
    contract = package / 'dist/index.js'

metadata = json.loads((package / 'package.json').read_text())
if metadata['version'] != dependency:
    raise SystemExit(f"Plugin API package version {metadata['version']} differs from host dependency {dependency}")
match = re.search(r"PLUGIN_API_VERSION\s*=\s*['\"]([^'\"]+)['\"]", contract.read_text())
if not match:
    raise SystemExit('Missing exported plugin API version')
version = match.group(1)
if metadata['notegen']['pluginApiVersion'] != version:
    raise SystemExit('Plugin API package metadata differs from its exported protocol version')
fork = (host / 'src/lib/plugins/plugin-api-version.ts').read_text()
match = re.search(r"FORK_PLUGIN_API_VERSION\s*=\s*['\"]([^'\"]+)['\"]", fork)
if not match or match.group(1) != version:
    raise SystemExit('Fork plugin protocol version differs from the plugin API package')
print(f'Host and @notegen/plugin-api@{dependency} use protocol {version}')
