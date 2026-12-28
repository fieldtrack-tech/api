#!/usr/bin/env bash
set -euo pipefail

guard="$PWD/scripts/check-migration-history.sh"
head=$(git rev-parse HEAD)
objects=$(git rev-parse --absolute-git-dir)/objects
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
git init -q "$fixture"
cd "$fixture"
export GIT_ALTERNATE_OBJECT_DIRECTORIES="$objects"
git config user.name Fixture
git config user.email fixture@example.invalid

commit() {
  git commit-tree "$(git write-tree)" -p "$head" -m fixture
}

reject() {
  local status=0
  bash "$guard" "$1" "$2" >/dev/null || status=$?
  [[ "$status" == 1 ]] || { echo "Expected a rejected migration diff, got $status" >&2; exit 1; }
}

file=supabase/migrations/00000000000000_baseline_schema.sql
blob=$(printf 'SELECT 1;\n' | git hash-object -w --stdin)
git read-tree "$head"
git update-index --add --cacheinfo "100644,$blob,supabase/migrations/20990101000000_fixture.sql"
added=$(commit)
bash "$guard" "$head" "$added"
git update-index --cacheinfo "100644,$blob,$file"
edited=$(commit)
reject "$head" "$edited"
git update-index --force-remove -- "$file"
reject "$head" "$(commit)"

# Squash merges need not retain the original repair commit in their history.
repair=e67971bb077bb0c24fd87d829ac44365ed36c851
if git cat-file -e "$repair^{commit}" 2>/dev/null && git merge-base --is-ancestor "$repair" "$head"; then
  bash "$guard" "$repair^" "$added"
  reject "$repair^" "$edited"
  git read-tree "$head"
  git update-index --force-remove -- supabase/manual/feat1_rollback.sql
  reject "$repair^" "$(commit)"
  git read-tree "$head"
  git update-index --add --cacheinfo "100644,$blob,supabase/migrations/20260329000200_feat1_rollback.sql"
  reject "$repair^" "$(commit)"
fi
echo "Append-only migration fixtures passed."
