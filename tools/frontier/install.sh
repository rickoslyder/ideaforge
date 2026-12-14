#!/bin/bash
# Install in the current user's private data directory. No public listener.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
dir="${FRONTIER_DIR:-$HOME/.local/share/frontier-history}"
units="$HOME/.config/systemd/user"
mkdir -p "$dir/app" "$units"
if ! test -x "$dir/env/bin/python"; then python3 -m venv "$dir/env"; fi
"$dir/env/bin/pip" install --disable-pip-version-check -q -r requirements.txt
install -m 600 archive.py epoch.py lineage.py sweep.py journal.py serve.py compare.py "$dir/app/"
if [ ! -s "$dir/config" ]; then
 tailscale status --json | python3 -c 'import json,sys
d=json.load(sys.stdin)
s=d["Self"]
print("FRONTIER_HOST="+s["DNSName"].rstrip(".")+":15443")
print("FRONTIER_OWNER="+d["User"][str(s["UserID"])]["LoginName"])' > "$dir/config"
fi
for name in archive sweep serve; do
 type=oneshot
 extra=""
 if [ "$name" = serve ];then type=simple;extra=Restart=on-failure;fi
 cat > "$units/frontier-$name.service" <<EOF
[Unit]
Description=Frontier History $name
After=network-online.target
[Service]
Type=$type
UMask=0077
EnvironmentFile=$dir/config
Environment=FRONTIER_DIR=$dir
WorkingDirectory=$dir/app
ExecStart=$dir/env/bin/python $dir/app/$name.py
NoNewPrivileges=true
TimeoutStartSec=15min
$extra
[Install]
WantedBy=default.target
EOF
 if [ "$name" = serve ]; then continue;fi
 schedule="*-*-* 09,21:15:00 UTC"
 if [ "$name" = archive ];then schedule="Sun *-*-* 08:15:00 UTC";fi
 cat > "$units/frontier-$name.timer" <<EOF
[Unit]
Description=Refresh Frontier History $name
[Timer]
OnCalendar=$schedule
Persistent=true
RandomizedDelaySec=300
[Install]
WantedBy=timers.target
EOF
done
systemctl --user daemon-reload
systemctl --user enable --now frontier-archive.timer frontier-sweep.timer frontier-serve.service
systemctl --user restart frontier-serve.service
