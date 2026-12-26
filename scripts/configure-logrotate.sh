#!/usr/bin/env bash
# Configure bounded journald log retention on AWS/Oracle engine hosts to prevent ENOSPC.
set -euo pipefail
sudo mkdir -p /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/n009.conf >/dev/null <<'EOF'
[Journal]
SystemMaxUse=100M
RuntimeMaxUse=50M
MaxRetentionSec=7day
EOF
sudo systemctl restart systemd-journald
sudo journalctl --vacuum-size=50M
df -h /
