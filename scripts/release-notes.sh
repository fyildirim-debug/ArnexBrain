#!/usr/bin/env bash
# Prints the release notes of a version: its section of CHANGELOG.md, followed by how to install.
#   scripts/release-notes.sh 0.1.0
set -euo pipefail
version="${1:?usage: release-notes.sh VERSION}"
cd "$(dirname "${BASH_SOURCE[0]}")/.."

notes="$(awk -v head="## [$version]" '
  index($0, head) == 1 { on = 1; next }
  on && (/^## \[/ || /^\[[^]]+\]: /) { exit }
  on { print }
' CHANGELOG.md)"
# Drop leading blank lines (the command substitution already drops trailing ones)
notes="$(printf '%s\n' "$notes" | sed -e '/./,$!d')"
[ -n "$notes" ] || { echo "CHANGELOG.md has no section for $version" >&2; exit 1; }

printf '%s\n\n' "$notes"
cat <<'TEXT'
---

**Install** on a fresh Linux server, or update an existing install with `./install.sh --update`:

```bash
curl -fsSL https://raw.githubusercontent.com/fyildirim-debug/ArnexBrain/main/install.sh | sudo bash
```

The [README](https://github.com/fyildirim-debug/ArnexBrain#readme) has a tour of the panel, how memory works and every setting.
TEXT
