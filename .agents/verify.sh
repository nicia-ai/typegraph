#!/usr/bin/env bash
set -euo pipefail
shopt -s inherit_errexit

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

export NODE_OPTIONS="--max-old-space-size=12288"

usage() {
  cat >&2 <<'EOF'
Usage: .agents/verify.sh <fast|full|perf|pg> [args...]

Modes:
  fast  Run typecheck, lint, guards project, and vitest related on changed files
        since merge-base with $VERIFY_BASE (default: origin/feat/write-gateway).
  full  Run format check (no writes), docs lint, eslint, typecheck, pnpm test,
        test:api-report, test:api-surface, and test:unused.
  perf  Record per-write performance counts by default; set
        TYPEGRAPH_PERF_GATE=enforce to make ratchet decisions fail the step.
        TYPEGRAPH_PERF_RECORD=<path> writes a JSON measurement record. Set
        TYPEGRAPH_PERF_INSTRUCTIONS=1 and TYPEGRAPH_PERF_BASE_TREE to a clean
        base checkout to include paired built-dist instructions; with the flag,
        a missing counter, missing base tree, or dirty tree fails in enforce mode.
        Without it, instructions reports skipped (unavailable). Set
        TYPEGRAPH_PERF_WINDOW_LOCK to a lock file path to wait for a perf window.
        Four stored metrics have a 3-minute limit; the paired instructions step,
        including both builds, has an 8-minute limit.
  pg    Run PostgreSQL suites against $POSTGRES_URL (refuses if unset or on
        port 5432; TYPEGRAPH_PG_MAX_WORKERS defaults to 2 and is capped at 4;
        never starts or removes containers).
EOF
}

resolve_verify_base() {
  if [[ "${VERIFY_BASE+set}" == "set" ]]; then
    if [[ -z "$VERIFY_BASE" ]] || ! git rev-parse --verify --quiet "${VERIFY_BASE}^{commit}" >/dev/null; then
      echo "ERROR: explicit VERIFY_BASE ref '${VERIFY_BASE}' does not exist." >&2
      return 1
    fi
    printf '%s\n' "$VERIFY_BASE"
    return 0
  fi
  if git rev-parse --verify --quiet "origin/feat/write-gateway^{commit}" >/dev/null; then
    printf '%s\n' "origin/feat/write-gateway"
    return 0
  fi
  if git rev-parse --verify --quiet "origin/main^{commit}" >/dev/null; then
    printf '%s\n' "origin/main"
    return 0
  fi
  echo "ERROR: default VERIFY_BASE ref 'origin/feat/write-gateway' (and fallback 'origin/main') do not exist." >&2
  return 1
}

require_docs_types() {
  if [[ -d "$REPO_ROOT/apps/docs" && ! -f "$REPO_ROOT/apps/docs/.astro/types.d.ts" ]]; then
    echo "ERROR: missing generated Astro types at apps/docs/.astro/types.d.ts (verify.sh does not write generated files). Run: pnpm --filter @nicia-ai/typegraph-docs exec astro sync" >&2
    return 1
  fi
}

collect_changed_typegraph_files() {
  local merge_base="$1"
  local diff_output
  diff_output="$(git diff --name-only "$merge_base")" || return 1
  local untracked_output
  untracked_output="$(git ls-files --others --exclude-standard)" || return 1
  local combined
  combined="$(printf '%s\n%s\n' "$diff_output" "$untracked_output" | sort -u)" || return 1

  local rel_path
  while IFS= read -r rel_path; do
    [[ -n "$rel_path" ]] || continue
    [[ "$rel_path" == packages/typegraph/* ]] || continue
    [[ -f "$REPO_ROOT/$rel_path" ]] || continue
    local pkg_rel="${rel_path#packages/typegraph/}"
    case "$pkg_rel" in
      tests/do-sqlite/* | tests/backends/postgres/*)
        continue
        ;;
      src/*.ts | src/**/*.ts | tests/*.ts | tests/**/*.ts | scripts/*.ts | scripts/**/*.ts)
        printf '%s\n' "$pkg_rel"
        ;;
    esac
  done <<< "$combined"
}

compute_git_worktree_fingerprint() {
  {
    printf '===STATUS===\n'
    git status --porcelain || exit 1
    printf '\n===DIFF===\n'
    git diff || exit 1
    printf '\n===CACHED===\n'
    git diff --cached || exit 1
    printf '\n===UNTRACKED CONTENT===\n'
    git ls-files --others --exclude-standard -z | while IFS= read -r -d '' file; do
      printf '%s\0' "$file"
      git hash-object -- "$file" || exit 1
    done
  } | git hash-object --stdin
}

assert_git_status_unchanged() {
  local fingerprint_before="$1"
  local fingerprint_after
  fingerprint_after="$(compute_git_worktree_fingerprint)" || return 1
  if [[ "$fingerprint_after" != "$fingerprint_before" ]]; then
    echo "ERROR: verify.sh full changed git worktree/index state during the run." >&2
    echo "--- fingerprint before ---" >&2
    printf '%s\n' "$fingerprint_before" >&2
    echo "--- fingerprint after ---" >&2
    printf '%s\n' "$fingerprint_after" >&2
    echo "--- git status --porcelain ---" >&2
    git status --porcelain >&2 || true
    return 1
  fi
}

run_fast() {
  echo "==> [verify:fast] typecheck"
  pnpm typecheck

  require_docs_types
  echo "==> [verify:fast] lint"
  pnpm lint

  echo "==> [verify:fast] test:guards"
  pnpm --filter @nicia-ai/typegraph test:guards

  local base_ref
  base_ref="$(resolve_verify_base)"
  local merge_base
  merge_base="$(git merge-base "$base_ref" HEAD)"

  local changed_list
  changed_list="$(collect_changed_typegraph_files "$merge_base")"
  local -a changed_files=()
  if [[ -n "$changed_list" ]]; then
    local pkg_rel
    while IFS= read -r pkg_rel; do
      [[ -n "$pkg_rel" ]] || continue
      changed_files+=("$pkg_rel")
    done <<< "$changed_list"
  fi

  if [[ "${#changed_files[@]}" -eq 0 ]]; then
    echo "==> [verify:fast] vitest related (no changed source/test/script files under packages/typegraph)"
  else
    echo "==> [verify:fast] vitest related (${#changed_files[@]} changed file(s) since $merge_base)"
    pnpm --filter @nicia-ai/typegraph exec vitest related --run \
      --project main --project pglite --project graph-merge \
      --passWithNoTests "${changed_files[@]}"
  fi
}

run_full() {
  local fingerprint_before
  fingerprint_before="$(compute_git_worktree_fingerprint)"

  echo "==> [verify:full] prettier check (no writes)"
  pnpm prettier

  echo "==> [verify:full] docs lint (no writes)"
  pnpm test:docs

  require_docs_types
  echo "==> [verify:full] lint"
  pnpm lint

  echo "==> [verify:full] typecheck"
  pnpm typecheck

  echo "==> [verify:full] test"
  pnpm test

  echo "==> [verify:full] test:api-report"
  pnpm --filter @nicia-ai/typegraph test:api-report

  echo "==> [verify:full] test:api-surface"
  pnpm --filter @nicia-ai/typegraph test:api-surface

  echo "==> [verify:full] test:unused"
  pnpm test:unused

  echo "==> [verify:full] perf"
  run_perf

  assert_git_status_unchanged "$fingerprint_before"
}

run_perf() {
  echo "==> [verify:perf] per-write counts"
  if [[ "${TYPEGRAPH_PERF_GATE:-record}" == "record" ]]; then
    pnpm --filter @nicia-ai/typegraph test:perf-counts || {
      echo "PERF RECORD FAILED: perf harness exited non-zero" >&2
      return 0
    }
  else
    pnpm --filter @nicia-ai/typegraph test:perf-counts
  fi
}

run_pg() {
  if [[ -z "${POSTGRES_URL:-}" ]]; then
    echo "ERROR: verify.sh pg requires POSTGRES_URL to be set (never starts or removes containers)." >&2
    return 1
  fi

  local parsed_port
  if ! parsed_port="$(
    node -e '
      const raw = process.env.POSTGRES_URL ?? "";
      let parsed;
      try {
        parsed = new URL(raw);
      } catch {
        console.error("ERROR: POSTGRES_URL is not a valid URL.");
        process.exit(1);
      }
      if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
        console.error(`ERROR: POSTGRES_URL must use postgres:// or postgresql:// (got ${parsed.protocol}).`);
        process.exit(1);
      }
      const port = parsed.port === "" ? "5432" : parsed.port;
      if (!/^\d+$/.test(port)) {
        console.error(`ERROR: POSTGRES_URL has an invalid port: ${port}`);
        process.exit(1);
      }
      process.stdout.write(port);
    '
  )"; then
    return 1
  fi

  if [[ "$parsed_port" == "5432" ]]; then
    echo "ERROR: verify.sh pg refuses POSTGRES_URL on port 5432 (explicit or default). Point POSTGRES_URL at an isolated test port." >&2
    return 1
  fi

  local workers="${TYPEGRAPH_PG_MAX_WORKERS:-2}"
  if [[ ! "$workers" =~ ^[1-9][0-9]*$ ]]; then
    echo "ERROR: TYPEGRAPH_PG_MAX_WORKERS must be a positive integer (got '$workers')." >&2
    return 1
  fi
  if (( workers > 4 )); then
    workers=4
  fi

  echo "==> [verify:pg] running PostgreSQL suites (port=$parsed_port, maxWorkers=$workers)"
  TYPEGRAPH_PG_MAX_WORKERS="$workers" POSTGRES_URL="$POSTGRES_URL" \
    pnpm --dir "$REPO_ROOT/packages/typegraph" exec ./scripts/test-postgres.sh "$@"
}

if [[ "$#" -lt 1 ]]; then
  usage
  exit 1
fi

mode="$1"
shift

case "$mode" in
  fast)
    run_fast "$@"
    ;;
  full)
    run_full "$@"
    ;;
  pg)
    run_pg "$@"
    ;;
  perf)
    run_perf "$@"
    ;;
  *)
    echo "ERROR: unknown verify mode '$mode'." >&2
    usage
    exit 1
    ;;
esac
