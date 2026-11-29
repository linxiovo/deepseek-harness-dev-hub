#!/usr/bin/env bash
# Source from the selected checkout in Omp Bash to access its tool builtins.
(
  fail() { printf 'worktree-preflight: %s\n' "$1" >&2; exit 2; }
  report() { printf '%s: %s — %s\n' "$1" "$2" "$3"; }

  windows=0
  case ${OSTYPE-} in windows*|msys*|mingw*|cygwin*) windows=1 ;; esac

  slash_path() {
    if [ "$windows" = 1 ]; then printf '%s' "${1//\\//}"; else printf '%s' "$1"; fi
  }
  physical() {
    local path
    path=$(realpath -e -- "$1" && printf '.') || return 1
    path=${path%$'\n.'}
    [[ $path != *$'\n'* && $path != *$'\r'* ]] || return 1
    case ${OSTYPE-} in
      msys*|mingw*|cygwin*) path=$(cygpath -am -- "$path") || return 1 ;;
    esac
    slash_path "$path"
  }
  same_path() {
    if [ "$windows" = 1 ]; then [ "${1,,}" = "${2,,}" ]; else [ "$1" = "$2" ]; fi
  }
  absolute_path() {
    if [ "$windows" = 1 ]; then
      [[ $1 == [A-Za-z]:/* || $1 == //* ]]
    else
      [[ $1 == /* ]]
    fi
  }
  git_root() {
    local path
    path=$(git -C "$1" rev-parse --show-toplevel) && physical "$path"
  }
  reported_root() {
    local path
    path=$(slash_path "$1") && absolute_path "$path" && [ -d "$path" ] && physical "$path"
  }

  if [ "$#" -lt 3 ] || [ "$#" -gt 4 ]; then
    fail 'usage: source plugin/scripts/worktree-preflight.sh <repo-relative-import-file> <1-based-line> <imported-symbol> [base-ref]'
  fi
  sample=$(slash_path "$1")
  [[ -n $sample && $sample != /* && $sample != *$'\r'* && $sample != *$'\n'* ]] || fail 'expected a repo-relative import file'
  if [ "$windows" = 1 ] && [[ $sample == [A-Za-z]:* ]]; then fail 'expected a repo-relative import file'; fi
  positive_integer='^[1-9][0-9]*$'
  [[ $2 =~ $positive_integer && -n $3 && $3 != *$'\r'* && $3 != *$'\n'* ]] || fail 'expected a 1-based line and a nonempty imported symbol'

  # Discover each Git root on disk, not through inherited overrides for another checkout.
  unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
  root=$(git_root .) || fail 'could not resolve the physical Git root'
  here=$(physical .) && same_path "$here" "$root" || fail 'run from the selected worktree root'
  file=$(physical "./$sample") && [ -f "$file" ] || fail 'import file does not exist'
  file_root=$(git_root "$(dirname -- "$file")") && same_path "$file_root" "$root" || fail 'import file belongs to a different Git root'
  awk -v line="$2" 'NR == line { found = 1; exit } END { exit !found }' "$file" || fail 'line is outside the import file or the file could not be read'

  head=$(git rev-parse --verify 'HEAD^{commit}') || fail 'HEAD does not resolve to a commit'
  branch=$(git symbolic-ref --quiet HEAD) || {
    [ "$?" = 1 ] || fail 'could not read the current branch'
    branch='(detached)'
  }
  base=$head
  if [ "$#" = 4 ]; then
    [ -n "$4" ] && base=$(git rev-parse --verify --end-of-options "${4}^{commit}") || fail 'base-ref does not resolve to a commit'
    git merge-base --is-ancestor "$base" "$head" || fail 'base must be an ancestor of HEAD (or HEAD itself)'
  fi
  printf 'Git root: %s\nbranch: %s\nHEAD: %s\nbase: %s\n' "$root" "${branch#refs/heads/}" "$head" "$base"

  probe_aoci() {
    local output claims claim actual next
    next=$(printf 'Bind the configured executable explicitly: aoci --repo %q mcp.' "$root")
    if ! command -v mcp__aoci_overview >/dev/null 2>&1; then
      report AOCI missing "Use an Omp session with the AOCI MCP tool. $next"
    elif ! output=$(mcp__aoci_overview --check-only --cognition-state-version cognition-state/v2 2>&1); then
      report AOCI unverified "Checkpoint probe failed. $next"
    elif ! claims=$(node -e '
      const reply = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const present = root => root != null && root !== "";
      const roots = [reply.assessment?.cognition_receipt?.runtime_repository_root,
                     reply.cognition_receipt?.runtime_repository_root].filter(present);
      if (!roots.length) process.exit(1);
      if (present(reply.runtime_repository_root)) roots.push(reply.runtime_repository_root);
      if (roots.some(root => typeof root !== "string" || /[\0\r\n]/.test(root))) process.exit(1);
      console.log(roots.join("\n"));
    ' <<< "$output" 2>/dev/null); then
      report AOCI unverified "No usable runtime_repository_root receipt in this checkpoint. $next"
    else
      while IFS= read -r claim; do
        if ! actual=$(reported_root "$claim" 2>/dev/null); then
          report AOCI unverified "Cannot resolve receipt root: $claim. $next"
          return
        elif ! same_path "$actual" "$root"; then
          report AOCI mismatch "Reported root: $actual. $next"
          return
        fi
      done <<< "$claims"
      report AOCI verified "Receipt root: $root (binding only)."
    fi
  }

  probe_lsp() {
    local output row path actual count='' matched=0 mismatch='' rc=0
    local header='^Found ([1-9][0-9]*) definition\(s\):$'
    local location='^  ([^[:space:]].*):[1-9][0-9]*:[1-9][0-9]*$'
    local wrong_root='^note:[[:blank:]]+typescript-native indexes (.+) only and cannot load the checkout .+$'
    local next='Use verified CodeGraph or read the selected worktree source.'
    if ! command -v lsp >/dev/null 2>&1; then
      report LSP missing "Use an Omp session with LSP. $next"
      return
    fi
    output=$(lsp definition --file "$file" --line "$2" --symbol "$3" --timeout 8 2>&1) || rc=$?
    while IFS= read -r row; do
      row=${row%$'\r'}
      if [[ $row =~ $wrong_root ]]; then
        report LSP mismatch "Server indexes ${BASH_REMATCH[1]} and cannot load this checkout. $next"
        return
      elif [[ $row =~ $header ]]; then
        count=${BASH_REMATCH[1]}
      elif [[ $row =~ $location ]]; then
        path=$(slash_path "${BASH_REMATCH[1]}")
        # Omp's relative display paths do not establish the server's base directory.
        if absolute_path "$path" && path=$(physical "$path" 2>/dev/null) && [ -f "$path" ] &&
            actual=$(git_root "$(dirname -- "$path")" 2>/dev/null); then
          if same_path "$actual" "$root"; then matched=$((matched + 1)); else mismatch=$actual; fi
        fi
      fi
    done <<< "$output"
    if [ "$rc" != 0 ]; then
      report LSP unverified "Definition probe failed (exit $rc). $next"
    elif [ -n "$mismatch" ]; then
      report LSP mismatch "Definition Git root: $mismatch. $next"
    elif [ "$matched" = "$count" ] && [ "$matched" != 0 ]; then
      report LSP verified "Definition Git root: $root."
    else
      report LSP unverified "No complete set of verifiable absolute definitions. $next"
    fi
  }

  probe_codegraph() {
    local output result state project actual
    if ! command -v codegraph >/dev/null 2>&1; then
      report CodeGraph missing 'Make CodeGraph available in Omp, or read the selected worktree source.'
    elif ! output=$(codegraph status --json 2>&1); then
      report CodeGraph unverified 'Status probe failed. Inspect codegraph status --json or read the worktree source.'
    elif ! result=$(node -e '
      const reply = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      const isRoot = path => typeof path === "string" && path.length > 0 && !/[\0\r\n]/.test(path);
      const isCount = value => Number.isSafeInteger(value) && value >= 0;
      const mismatch = reply.worktreeMismatch;
      if (isRoot(mismatch?.indexRoot) && isRoot(mismatch?.worktreeRoot)) {
        console.log("mismatch\n" + mismatch.indexRoot);
      } else {
        if (!isRoot(reply.projectPath)) process.exit(1);
        const { initialized, rebuildInProgress, index, pendingChanges } = reply;
        const changes = [pendingChanges?.added, pendingChanges?.modified, pendingChanges?.removed];
        const state = mismatch != null ? "unverified"
          : initialized === false ? "uninitialized"
          : initialized !== true ? "unverified"
          : rebuildInProgress === true ? "rebuilding"
          : rebuildInProgress !== false || !changes.every(isCount) ? "unverified"
          : ["indexing", "partial", "failed"].includes(index?.state) || index?.reindexRecommended === true ? "incomplete"
          : [...changes, index?.pendingRefs, index?.filesNeedingReindex].some(n => isCount(n) && n > 0) ? "pending"
          : "verified";
        console.log(state + "\n" + reply.projectPath);
      }
    ' <<< "$output" 2>/dev/null); then
      report CodeGraph unverified 'Status did not prove a project root and freshness. Read the worktree source.'
    else
      state=${result%%$'\n'*}
      project=${result#*$'\n'}
      if [ "$state" = mismatch ]; then
        report CodeGraph mismatch "Reported index root: $project. Use only an index bound to $root, or read the worktree source."
      elif ! actual=$(reported_root "$project" 2>/dev/null); then
        report CodeGraph unverified "Cannot resolve project root: $project. Read the worktree source."
      elif ! same_path "$actual" "$root"; then
        report CodeGraph mismatch "Project root: $actual. Use only an index bound to $root, or read the worktree source."
      else
        case $state in
          uninitialized) report CodeGraph uninitialized 'Initialize CodeGraph separately if needed, or read the worktree source.' ;;
          rebuilding) report CodeGraph pending 'Rebuild in progress. Recheck after it finishes; use source meanwhile.' ;;
          incomplete) report CodeGraph pending 'Index incomplete or stale. Rebuild separately and recheck before use.' ;;
          pending) report CodeGraph pending 'Index changes pending. Run codegraph sync separately, then recheck.' ;;
          verified) report CodeGraph verified "Fresh index at $root." ;;
          *) report CodeGraph unverified 'Status did not prove index freshness. Read the worktree source.' ;;
        esac
      fi
    fi
  }

  probe_aoci
  probe_lsp "$@"
  probe_codegraph
  exit 0
)
