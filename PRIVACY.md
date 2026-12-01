# Privacy

LDA Local Assets ("the tool") is a free, development-only local stand-in compatible with Optimizely DAM for Optimizely CMS 13. It is part of Local Developer Accelerator (LDA), compatible with Optimizely CMS 13. Built by Coding Koala. This notice explains what data it handles. Not affiliated with or endorsed by Optimizely. Optimizely is a trade mark of its owner.

## Summary
- The tool runs entirely on your own computer.
- It has no telemetry, analytics, crash reporting or tracking. Coding Koala receives no data from it.
- It stores the assets you upload and copies of what your CMS site sends it on your disk. Treat that folder as sensitive.

## Network connections
The tool only connects to other computers in these cases:

| When | Destination | What is sent |
|---|---|---|
| Installing as a Windows service (once) | github.com (WinSW release download) | A normal download request (your IP address) |
| Checking for updates with the LDA CLI (only when you ask, or if you turn on automatic checks) | api.github.com / registry.npmjs.org | Your IP address and the current version |

**Pull (off by default).** If you set up a remote and run a pull, the tool connects from your computer to the Optimizely service you name, using your own credentials, and makes read-only requests to copy that content to this computer. Nothing is sent to Coding Koalas Pty Ltd. Your credentials are not stored in the tool's files or logs. Pulled content stays in the tool's data folder until you delete it.

Other traffic is between your CMS site, your browser and the local services on your own machine (127.0.0.1), including the Graph gateway address you link an instance to (normally the local LDA Local Graph).

## What is stored
Data folder (default `C:\ProgramData\Coding Koala\Local Developer Accelerator\Assets`, or the folder you chose at install):
- Assets you upload, with their titles, descriptions, alt text, tags and folders, and the sample assets you add.
- Opt-in pulled metadata, folders, custom fields and rendition relationships; files only when requested. Interrupted staging, unresolved-link reports and pull history also stay in the existing sensitive data folder. Remote client secrets and rotating refresh tokens stay only in the developer's Windows Credential Manager; access tokens stay in CLI memory. Pull control requests and their bodies are excluded from request logs.
- Usage (lineage) records sent by your CMS site, which include page names and addresses.
- Generated client IDs and secrets for each instance, and the Graph credentials you enter.
- Request logs, which can contain full request and response bodies. Authentication headers are redacted, but content in bodies is not.

When installed as a service, the data folder is readable only by administrators and the service account. Do not copy it to shared drives, tickets or source control.

## Your responsibility
If your assets or CMS content contain personal data, you (or your employer or client) remain responsible for it under the law that applies to you (for example the Privacy Act 1988 or GDPR). Coding Koala never receives it and is not a processor of it. Prefer test data over production copies.

## Deleting data
- One instance: use "Delete instance" in the instance's dashboard page and choose "Delete local data and log folders".
- One instance's assets: use "Clear instance" in the instance's dashboard page.
- All copied data for one instance, including files, resume checkpoints, provenance, pull history and content request logs: use "Delete pulled data" or `npm run pull -- delete INSTANCE`. The remote configuration and Windows credential entry remain so a later authorized pull is possible.
- Everything: run `lda uninstall --purge`, or stop the service and delete the data folder (`scripts\service.ps1 uninstall -RemoveData`).

## Contact
Questions: privacy@codingkoala.io. Last updated: 2026-10-16.
