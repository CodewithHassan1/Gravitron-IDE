# Gravitron Extension API v1 (`gravitronApiVersion: "1.0"`)

Gravitron IDE runs extensions in an isolated host separate from the Electron main process. On Windows it uses the bundled AppContainer launcher with Job Object limits; Docker is an optional backend on supported configurations. The host fails closed when no verified isolation backend is available. Extensions never receive Gateway secrets or host environment credentials.

## 1. Manifest (`package.json`)

```json
{
  "name": "word-counter",
  "publisher": "local",
  "version": "1.0.0",
  "displayName": "Workspace Word Counter",
  "description": "Counts words in a workspace file inside the isolated extension host.",
  "gravitronApiVersion": "1.0",
  "main": "index.js",
  "permissions": ["commands", "workspace:read", "notifications"],
  "contributes": {
    "commands": [
      {
        "command": "wordCounter.countReadme",
        "title": "Count Words in README.md"
      }
    ]
  }
}
```

### Supported Manifest Fields
- `name` (required): Alphanumeric, `.`, `_`, `-`.
- `version` (required): Semver string.
- `publisher` (optional, default `"local"`): Combined with `name` as `<publisher>.<name>`. Duplicate IDs are rejected on install.
- `gravitronApiVersion` (required, or `engines.gravitron`): Must be `"1.0"`, `"1.0.0"`, or `"^1.0.0"`.
- `main` (required): Relative path to a CommonJS script strictly inside the extension directory (symlinks or `..` escaping the directory are rejected).
- `permissions` (optional allowlist):
  - `"commands"` — register and invoke extension commands.
  - `"workspace:read"` — read regular files (up to 512 KB) inside the currently active workspace, mounted read-only at `/workspace`.
  - `"notifications"` — emit `info`, `warn`, and `error` notifications back to the IDE.
- `contributes.commands`: Array of `{ command, title, category? }`.

### Unsupported VS Code APIs
Gravitron does **not** claim VS Code extension compatibility. Manifests targeting `engines.vscode` without `gravitronApiVersion: "1.0"` are marked `unsupported` and refused activation. VS Code-only contribution points (`views`, `webviews`, `customEditors`, `debuggers`, `authentication`, `menus`, `keybindings`, `languages`, `grammars`, `themes`, `configuration`, `taskDefinitions`) are explicitly flagged as unsupported.

## 2. Extension Entrypoint & Bounded API v1

Your `main` script must export `activate(context)` and may optionally export `deactivate()`:

```js
'use strict';

module.exports = {
  activate(context) {
    context.logger.info(`Activated ${context.extensionId} (API v${context.apiVersion})`);

    context.commands.registerCommand('wordCounter.countReadme', () => {
      const content = context.workspace.readFile('README.md');
      const words = content.trim() ? content.trim().split(/\s+/).length : 0;
      context.notifications.info(`README.md has ${words} words.`);
      return { file: 'README.md', words, apiVersion: context.apiVersion };
    });
  },

  deactivate() {
    // Optional cleanup before container exits
  },
};
```

## 3. Isolation & Security Boundary
- **Windows:** The bundled `gravitron-ext-sandbox.exe` configures AppContainer and Job Object restrictions. The launcher must be present and pass its probe; otherwise execution fails closed unless another verified backend is available.
- **Docker:** Where selected, the host uses a non-root container, a read-only extension mount and workspace mount, bounded resources, and default-deny networking.
- **Mounts:** The extension directory is read-only to the host; the active workspace is read-only and mounted only when `workspace:read` is declared.
- **Fail-closed:** If no verified isolation backend is available, activation returns `blocked_isolation_unavailable` and refuses host Node execution.
- **Installation:** The current supported installation path is a local extension folder into the per-user Gravitron extension store. Open VSX catalogue browsing does not imply that a listed VS Code extension is compatible or installable.
