#!/usr/bin/env bash
# Uninstall SkillForge system integration. Keeps the directory/data unless --purge.
# Usage: sudo ./uninstall.sh [--purge]
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="skillsforge"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
PURGE=0
if [ "${1:-}" = "--purge" ]; then PURGE=1; fi

if [ "$(id -u)" -ne 0 ]; then
  echo "uninstall.sh: run as root (sudo $0 [--purge])" >&2
  exit 1
fi

if command -v systemctl >/dev/null 2>&1; then
  systemctl disable --now "$SERVICE_NAME" >/dev/null 2>&1 || true
fi
rm -f "$SERVICE_FILE"
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload >/dev/null 2>&1 || true
fi
echo "uninstall.sh: removed $SERVICE_NAME service"

if [ "$PURGE" -eq 1 ]; then
  cd /
  rm -rf "$APP_DIR"
  echo "uninstall.sh: purged $APP_DIR (the skills library outside this directory is not touched)"
else
  echo "uninstall.sh: service removed; application directory and config kept at $APP_DIR"
  echo "  (use --purge to delete the directory as well)"
fi
