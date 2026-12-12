# Changelog

## 1.1.0 - 2026-12-12

### Added

- Agent permission controls now reflect main-process policy decisions, with scoped grants, revocation checks, and audit events.
- Workspace trust prompts appear when opening a workspace that has not been trusted, with a restricted-mode option.
- Agent conversations preserve tool activity order, show command output in collapsible cards, and include file-analysis provenance.
- Extensions can browse and search live Open VSX catalogue metadata, filter by category, sort results, and inspect extension details.

### Changed

- Removed AppContainer and Docker implementation success messaging from the ordinary Extensions interface. Existing isolation enforcement is retained.
- Updated the Extension API documentation to describe the current isolated runtime and supported API boundary.

### Marketplace limitation

This release provides Open VSX discovery only. Registry VSIX installation, automated Gravitron compatibility assessment, and marketplace update/uninstall workflows are not included. Extensions installed from local folders continue to use the existing Gravitron API v1 installation and isolation flow.

### Windows distribution

No Windows installer is attached to this release. The available build is not Authenticode-signed; distribute an installer only after signing it with the project's trusted release certificate.
