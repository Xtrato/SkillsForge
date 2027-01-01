#!/usr/bin/env bash
# Install or refresh SkillForge from this directory (self-contained).
# Usage: sudo ./install.sh
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SERVICE_NAME="skillsforge"
SERVICE_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
APP_FILES=(server.py static/index.html static/app.js static/style.css)

if [ "$(id -u)" -ne 0 ]; then
  echo "install.sh: run as root (sudo $0)" >&2
  exit 1
fi

for f in "${APP_FILES[@]}"; do
  if [ ! -f "$APP_DIR/$f" ]; then
    echo "install.sh: missing $APP_DIR/$f — run install.sh from the SkillForge directory" >&2
    exit 1
  fi
done

PYTHON_BIN="${PYTHON_BIN:-$(command -v python3 || true)}"
if [ -z "$PYTHON_BIN" ]; then
  echo "install.sh: python3 is required" >&2
  exit 1
fi

# Normalise config.json for this directory/device
"$PYTHON_BIN" - "$APP_DIR" <<'PY'
import json
import os
import sys

app = sys.argv[1]
cfg_path = os.path.join(app, "config.json")
defaults = {
    "skills_dir": "~/skills",
    "host": "0.0.0.0",
    "port": 8081,
    "title": "SkillForge",
}
cfg = {}
if os.path.isfile(cfg_path):
    try:
        with open(cfg_path, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            cfg = data
    except Exception as exc:
        print(f"install.sh: warning: could not parse existing config.json ({exc}); starting from defaults")
for k, v in defaults.items():
    if k not in cfg or cfg[k] in (None, ""):
        cfg[k] = v
try:
    cfg["port"] = int(cfg.get("port") or defaults["port"])
except (TypeError, ValueError):
    cfg["port"] = defaults["port"]
skills_dir = os.path.realpath(os.path.expanduser(str(cfg.get("skills_dir") or defaults["skills_dir"])))
try:
    os.makedirs(skills_dir, exist_ok=True)
except OSError as exc:
    print(f"install.sh: warning: could not create skills_dir {skills_dir}: {exc}")
cfg["skills_dir"] = skills_dir
with open(cfg_path, "w", encoding="utf-8") as f:
    json.dump(cfg, f, indent=2)
    f.write("\n")
os.chmod(cfg_path, 0o600)
print(f"install.sh: updated {cfg_path}")
PY

SKILLS_DIR_SHELL="$("$PYTHON_BIN" - "$APP_DIR/config.json" <<'PY'
import json, os, sys
cfg = json.load(open(sys.argv[1], encoding="utf-8"))
print(os.path.realpath(os.path.expanduser(str(cfg.get("skills_dir") or "~/skills"))))
PY
)"
PORT_SHELL="$("$PYTHON_BIN" - "$APP_DIR/config.json" <<'PY'
import json, sys
cfg = json.load(open(sys.argv[1], encoding="utf-8"))
print(cfg.get("port", 8081))
PY
)"

# systemd service
cat > "$SERVICE_FILE" <<UNIT
[Unit]
Description=SkillForge — skills library web UI
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
ExecStart=$PYTHON_BIN $APP_DIR/server.py
Environment=PYTHONUNBUFFERED=1
Restart=always
RestartSec=2

[Install]
WantedBy=multi-user.target
UNIT
echo "install.sh: wrote $SERVICE_FILE"
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload
  systemctl enable --now "$SERVICE_NAME"
  systemctl restart "$SERVICE_NAME"
  sleep 1
  systemctl --no-pager --lines=0 status "$SERVICE_NAME" || true
else
  echo "install.sh: systemctl not available; start server manually: $PYTHON_BIN $APP_DIR/server.py"
fi

echo
echo "SkillForge installed from $APP_DIR"
echo "  Skills directory: $SKILLS_DIR_SHELL"
echo "  Config: $APP_DIR/config.json (port $PORT_SHELL)"
echo "  Open http://<host>:$PORT_SHELL/"
echo "  Uninstall: sudo $APP_DIR/uninstall.sh [--purge]"
