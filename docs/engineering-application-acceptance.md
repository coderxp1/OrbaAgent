# Isolated application acceptance

Use the authenticated staging Chat session and the private `coderxp1/orba-agent-acceptance` repository. The scoped GitHub App has already verified a new text-file commit and readback. Its current tool rejects application source paths, and Chat does not register terminal or container tools for this pilot. The computer-runtime package currently starts and logs a service name.

Before the generated application runs, provision an approved disposable worker separate from the Orba web and H200 services. Mount only the task workspace. Do not mount provider secrets, shared customer volumes, or a host Docker socket. Run with bounded CPU, RAM, disk, process count and wall time. Keep network access off during tests unless a separately authorized dependency fetch needs it. Return exit status and bounded output to the existing authorization and activity feeds.

The acceptance task must originate in Chat. Capture the generated project, actual test results, verified commit and reproducible image build. Obtain deployment approval before publishing an endpoint. A fixture or manually authored application does not qualify as acceptance evidence.
