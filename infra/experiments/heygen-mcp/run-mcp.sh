#!/bin/sh
set -eu
# Fixed administrative entry point: no model-supplied command, policy path or flags.
test "$#" -eq 0
exec systemd-run --quiet --unit=orba-heygen-mcp --wait --pipe --collect \
 -p DynamicUser=yes -p StateDirectory=orba-heygen-mcp -p StateDirectoryMode=0700 \
 -p LoadCredential=heygen_api_key:/etc/orba/secrets/heygen_api_key \
 -p LoadCredential=heygen_policy:/opt/orba-heygen-connector/phase2/policy.disabled.json \
 -p ProtectSystem=strict -p ProtectHome=yes -p PrivateTmp=yes -p PrivateDevices=yes \
 -p NoNewPrivileges=yes -p 'CapabilityBoundingSet=' -p ProtectProc=invisible \
 -p RestrictSUIDSGID=yes -p LimitCORE=0 -p MemoryMax=256M -p CPUQuota=50% \
 -p TasksMax=24 -p RuntimeMaxSec=1800 \
 /usr/bin/python3 -B /opt/orba-heygen-connector/phase2/server.py
