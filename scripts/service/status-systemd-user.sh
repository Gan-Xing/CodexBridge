#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=scripts/service/_common.sh
source "${SCRIPT_DIR}/_common.sh"

require_linux
require_systemctl
require_unit_installed

service_status=0
systemctl --user status "${SERVICE_NAME}" --no-pager || service_status=$?

require_node_bin
cd "${ROOT_DIR}"
"${NODE_BIN}" --import tsx src/cli.ts weixin status --state-dir "${STATE_DIR}"
exit "${service_status}"
