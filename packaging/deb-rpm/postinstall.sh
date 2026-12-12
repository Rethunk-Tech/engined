#!/bin/sh
# dpkg passes "configure" (and the old version on an upgrade); rpm passes 1 (install) or 2 (upgrade).
upgrade=
case "$1" in
  configure) [ -n "$2" ] && upgrade=1 ;;
  2) upgrade=1 ;;
esac

if [ -n "$upgrade" ]; then
  echo '==> Restart them as each user running them: systemctl --user daemon-reload && systemctl --user restart engined.service engined-configsvc.service'
  exit 0
fi

cat <<'MSG'
==> engined and engined-configsvc run as systemd --user services. As each
    user that wants them:
      systemctl --user enable --now engined.service engined-configsvc.service engined-probe.timer
    On first start engined-configsvc enables the claude and cursor CLIs it
    finds on this account, so those answer with no editing. For anything else,
    open the Web UI: `engined --configsvc-url` prints its address (also in
    `journalctl --user -u engined-configsvc`). To write the config by hand,
    start from /usr/share/engined/config.example.toml and delete the routes
    naming model files you do not have first: a missing file refuses to load.
    (Schema for editors: /usr/share/engined/config.schema.json.)
    A Cursor client pointed at the door reaches it only through TLS; to serve one,
    also run systemctl --user enable --now engined-tls.service (needs docker).
    To keep the services running after you log out: sudo loginctl enable-linger $USER
==> Engine images are built locally, not pulled; the first request to a
    missing one names the `docker build` line. The shipped images target
    AMD Strix Halo. See /usr/share/doc/engined/HUMANS.md.
MSG
