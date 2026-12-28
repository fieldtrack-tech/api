#!/usr/bin/env bash
set -euo pipefail

base=$(git merge-base "${1:?base revision required}" "${2:?head revision required}")
head=$(git rev-parse --verify "$2^{commit}")
tree=$(git rev-parse --verify "$base:supabase/migrations")

# Only the original pre-replay tree can transition through this exact commit:
# two PostgreSQL replay fixes and two non-forward scripts moved to manual/.
repair=e67971bb077bb0c24fd87d829ac44365ed36c851
if [[ "$tree" == 4e808473d6216ec16ee4e313e089e6283ef13613 ]] &&
   git cat-file -e "$repair^{commit}" && git merge-base --is-ancestor "$repair" "$head"; then
  git diff --no-renames --name-status --exit-code "$repair" "$head" -- \
    supabase/manual/feat1_rollback.sql supabase/manual/migration-complete.sql \
    supabase/migrations/20260329000200_feat1_rollback.sql supabase/migrations/migration-complete.sql
  base=$repair
fi

git diff --no-renames --name-status --exit-code --diff-filter=MDT "$base" "$head" -- supabase/migrations
