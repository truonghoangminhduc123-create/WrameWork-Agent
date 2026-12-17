# WrameWork-Agent Chat UI

The frontend is a self-hosted React shell using the upstream Anter AI Chat SDK (MIT), pinned to commit d5a7ba46d0d68e7f62db71ef058866426446ce8e.

The adapter talks only to the existing same-origin /api endpoints. Provider credentials remain in D1 and are never shipped to the browser. The legacy control panel remains available at /admin.

Build with npm run build from the repository root after installing dependencies.
