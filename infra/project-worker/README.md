# Dedicated project worker pilot

Use a dedicated Ubuntu 24.04 LTS x86-64 VM with 4 vCPU, 8 GiB RAM and at least 160 GiB SSD. Run one project command at a time for the initial pilot. The host needs no GPU. Put worker state on a dedicated, size-bounded filesystem and give the private reverse proxy a separate filesystem for its credentials. The command sandbox starts without dependency egress.

## Provisioning

1. Install a supported Node.js release, Bubblewrap and util-linux. Verify unprivileged user namespaces with the distribution's supported AppArmor policy while running as the service account. Keep host-wide namespace protections enabled.
2. Create the non-login system user and group named orba-worker. Create /var/lib/orba-project-worker/workspaces and /var/lib/orba-project-worker/replay as mode 0700 owned by that account. Mount persistent bounded storage before creating the directories. Reconcile replay records and task state only during controlled maintenance, after all outstanding leases have expired.
3. Build the computer-runtime and shared packages from the exact rollout revision. Install the runtime distribution and its workspace dependency under /opt/orba-project-worker with root-owned files. Install orba-project-worker.service under /etc/systemd/system.
4. Provision a separate random 32-byte signing key via the server secret store. The VM copy goes in /etc/orba-project-worker/signing-key with mode 0400 and root ownership. Mount the matching copy read-only on the staging web service. Keep the key and GitHub, IONOS, production and upload credentials outside the sandbox.
5. Connect staging to worker through a private HTTPS reverse proxy. Restrict its callers to the staging ingress identity and network. Keep the worker bound to loopback. Apply connection and request-rate limits, forward disconnects to the worker, and omit verification headers and bodies from proxy logs. Deny worker egress by default.
6. Verify the unit, namespace setup, quota enforcement and cancellation under the actual production-equivalent unit. Include isolation checks for host credentials, cgroup limits, runaway descendants, concurrent launch and storage exhaustion. Keep the Chat switch unset until these checks pass.
7. For the private pilot, set ORBA_PROJECT_WORKER_ENABLED=true, ORBA_PROJECT_WORKER_ORIGIN, ORBA_PROJECT_WORKER_KEY_FILE, ORBA_PROJECT_WORKER_TENANT and ORBA_PROJECT_WORKER_USER on staging. Confirm another user cannot discover or call the tool and that the execution approval policy is active. Roll back by unsetting the switch and stopping the worker. Preserve workspace and replay state for investigation.

The command transport treats an ambiguous response as an unknown outcome. Review the project before retrying an operation that can change state. Dependency egress, sandbox-root package installation and OCI builds require separate qualification before enablement.

## KVM qualification deployment

Install QEMU, cloud-image-utils and genisoimage on the dedicated host. Use the
verified Ubuntu 24.04 image as a read-only backing image and create a 16 GiB
qcow2 overlay for the pilot. Preserve the overlay when restarting or replacing
the guest process. The host unit expects the overlay and read-only NoCloud and
provisioning ISOs under /var/lib/orba-worker/pilot.

Install the worker runtime, Node 24, Python, Bubblewrap, gzip and the guest
units inside the guest. Keep the executable used by project commands under
/usr, since /opt is outside the command sandbox. Install orba-bwrap under
/etc/apparmor.d in the guest and load it with apparmor_parser. The rule applies
to the Bubblewrap executable and leaves the guest-wide user namespace policy
enabled. Bubblewrap drops capabilities and applies a workload seccomp filter that blocks namespace creation and joining
before it invokes the project command. The x86-64 filter rejects clone3 with ENOSYS to permit standard library fallback to clone. The command receives no proc mount. The AppArmor profile uses flags=(unconfined) for the launcher, so it is not a file-access policy. The guest boundary, Bubblewrap mounts and post-setup filter remain essential.

Provision signing material separately through protected storage. Keep it
outside the workspace and mount it with systemd LoadCredential. Never commit
provisioning ISOs containing secrets. Start the bridge inside the guest and
use the host's vsock connection to CID 94, port 9466, for qualification. Keep
the worker HTTP service on guest loopback.

Before replacing the guest configuration, stop the pilot unit and retain its
disk and previous seed. Restore those inputs and restart the previous unit
for rollback. This single guest is an owner qualification target. A production
supervisor still needs per-project guest allocation and an authenticated
orchestrator transport.
