# Security Policy

## Supported versions

The project is at `0.1.x`. Security fixes are made on `main`.

## Reporting a vulnerability

Report security problems privately through GitHub's **private vulnerability reporting**
(the "Report a vulnerability" button under the Security tab of this repository). Please do
not open a public issue for a vulnerability.

A useful report contains:

- the affected commit or version,
- a minimal reproduction — the tool call, config excerpt or command line,
- what you observed and what you expected instead.

## Scope

In scope:

- a path by which a credential (token, `Authorization` header, or vault output) is printed
  in tool output, error envelopes, logs, or the `/onedev-doctor` report;
- a path that bypasses the write gates: `onedev_migrate` default `dryRun`, the exact
  `confirm` match, terminal-state rejection on `update`, or the read-only contract of
  `/onedev-doctor`;
- an attachment download that escapes the same-origin allow-list or the size limit;
- an escape from the daemon boundary or file-permission checks (config `0600`, socket `0600`,
  state directory `0700`).

Out of scope:

- vulnerabilities in a OneDev server or its REST API — report those to the OneDev project;
- documentation or example snippets that use placeholder credentials;
- a tool failing loudly with a structured error for an unsupported instance configuration.
