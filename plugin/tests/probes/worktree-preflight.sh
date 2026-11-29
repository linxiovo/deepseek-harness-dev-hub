# From the worktree root in standalone Bash (Git Bash on Windows): bash plugin/tests/probes/worktree-preflight.sh
(
  set -euo pipefail
  root=$(git rev-parse --show-toplevel)
  target=$root/plugin/src/deployment.ts
  other=$root/plugin
  aoci_root=$root graph_root=$root graph_pending=0 lsp_case=absolute

  mcp__aoci_overview() {
    node -e 'console.log(JSON.stringify({assessment:{cognition_receipt:{runtime_repository_root:process.argv[1] || null}}}))' "$aoci_root"
  }
  lsp() {
    printf 'Found 1 definition(s):\n'
    if [[ $lsp_case == relative ]]; then
      printf '  plugin/src/deployment.ts:76:17\n'
    else
      printf '  %s:76:17\n' "$target"
    fi
    if [[ $lsp_case == mismatch ]]; then
      printf 'note: typescript-native indexes %s only and cannot load the checkout %s\n' "$other" "$root"
    fi
  }
  codegraph() {
    node -e 'console.log(JSON.stringify({initialized:true,projectPath:process.argv[1],rebuildInProgress:false,pendingChanges:{added:0,modified:Number(process.argv[2]),removed:0}}))' "$graph_root" "$graph_pending"
  }

  expect_report() {
    local report statuses
    report=$(source plugin/scripts/worktree-preflight.sh plugin/src/app/runtime-mode.ts 4 runtimeModeOf)
    statuses=$(printf '%s\n' "$report" | awk '/^(AOCI|LSP|CodeGraph):/ { print $1, $2 }')
    if [[ $statuses != "$1" ]]; then
      printf 'Unexpected preflight report:\n%s\n' "$report" >&2
      return 1
    fi
  }

  expect_report $'AOCI: verified\nLSP: verified\nCodeGraph: verified'
  aoci_root=$other graph_pending=1 lsp_case=mismatch
  expect_report $'AOCI: mismatch\nLSP: mismatch\nCodeGraph: pending'
  aoci_root='' graph_root=$other lsp_case=relative
  expect_report $'AOCI: unverified\nLSP: unverified\nCodeGraph: mismatch'
  printf 'Worktree preflight: proved bindings accepted; wrong, unknown and pending bindings refused.\n'
)
