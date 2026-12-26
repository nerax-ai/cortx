#!/bin/sh
':' //; command -v bun >/dev/null || { echo 'cortx requires Bun >=1.3.14 on PATH.' >&2; exit 127; }; exec bun --no-env-file "$0" "$@"
// The shell line above is a JS comment after the ':' expression. Re-exec
// this file under Bun so npm symlinks, terminal ownership and signals work.
if (!globalThis.Bun?.semver?.satisfies(Bun.version, '>=1.3.14')) {
  console.error('cortx requires Bun >=1.3.14 on PATH.');
  process.exit(1);
}
await import('./cli.js');
