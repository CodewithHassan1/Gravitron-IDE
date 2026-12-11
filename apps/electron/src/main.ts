import * as path from 'path';
import * as fs from 'fs';
import { pathToFileURL } from 'url';
import { app, protocol, net } from 'electron';

function redactSensitiveText(input: unknown): string {
  const text = input instanceof Error ? `${input.name}: ${input.message}` : String(input ?? '');
  return text
    .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/sk-[A-Za-z0-9\-_]{16,}/g, '[REDACTED_API_KEY]');
}

process.on('uncaughtException', (err) => {
  console.error('[main] Uncaught exception:', redactSensitiveText(err));
});

process.on('unhandledRejection', (reason) => {
  console.error('[main] Unhandled rejection:', redactSensitiveText(reason));
});

// Bootstrap development environment variables ONLY when unpackaged in non-production dev mode
if (!app.isPackaged && process.env.NODE_ENV !== 'production') {
  try {
    const candidateEnvPaths = [
      path.resolve(__dirname, '..', '..', '..', '..', '.env'),
      path.resolve(__dirname, '..', '..', '..', '.env'),
      path.resolve(process.cwd(), '.env'),
      path.resolve(process.cwd(), '..', '..', '.env'),
    ];
    for (const rootEnvPath of candidateEnvPaths) {
      if (fs.existsSync(rootEnvPath)) {
        const content = fs.readFileSync(rootEnvPath, 'utf8');
        for (const line of content.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const idx = trimmed.indexOf('=');
          if (idx > 0) {
            const key = trimmed.slice(0, idx).trim();
            let val = trimmed.slice(idx + 1).trim();
            if (
              (val.startsWith('"') && val.endsWith('"')) ||
              (val.startsWith("'") && val.endsWith("'"))
            ) {
              val = val.slice(1, -1);
            }
            val = val.replace(/\\n/g, '\n');
            if (!process.env[key]) {
              process.env[key] = val;
            }
          }
        }
        break;
      }
    }
  } catch {
    // Ignore optional local dev .env loading errors
  }
}

import { ApplicationHost } from './ApplicationHost';
import { ServiceIds } from './services/ServiceIds';
import { WindowService } from './services/WindowService';
import { ExternalLinkService } from './services/ExternalLinkService';
import { ElectronShellLauncher } from './services/ElectronShellLauncher';
import { TerminalService } from './services/TerminalService';
import { WorkspaceService } from './services/WorkspaceService';
import { WorkspaceEventBroker } from './services/WorkspaceEventBroker';
import { FileWatcherService } from './services/FileWatcherService';
import { TaskService } from './services/tasks/TaskService';
import { MenuService } from './services/MenuService';
import { WorkspaceExecutionService } from './services/execution/WorkspaceExecutionService';
import { ExecutionContextResolver } from './services/execution/ExecutionContextResolver';
import { DefaultProfileResolver } from './services/execution/resolvers/ProfileResolver';
import { DefaultEnvironmentResolver } from './services/execution/resolvers/EnvironmentResolver';
import { DefaultWorkingDirectoryResolver } from './services/execution/resolvers/WorkingDirectoryResolver';
import { DefaultShellResolver } from './services/execution/resolvers/ShellResolver';
import { RegistryCapabilityResolver } from './services/execution/resolvers/CapabilityResolver';
import { ExecutionPolicyPipeline } from './services/execution/policies/IExecutionPolicyPipeline';
import { ShellPolicy, WorkspaceTrustPolicy } from './services/execution/policies/Policies';
import { ExecutionPolicyService } from './services/security/ExecutionPolicyService';
import { ExecutionBackendRegistry } from './services/terminal/pty/types';
import { LocalBackend } from './services/terminal/pty/LocalBackend';
import { DockerBackend } from './services/terminal/pty/DockerBackend';
import { WebSocketTerminalServer } from './services/WebSocketTerminalServer';
import { IntelligenceManager } from './services/IntelligenceManager';
import { AgentIpcService } from './services/AgentIpcService';
import { GoogleOAuthService } from './services/GoogleOAuthService';
import { UpdateService } from './services/UpdateService';
import { ConfigService } from './services/ConfigService';
import { ModelManagerService } from './services/models/ModelManagerService';
import { GitService } from './services/GitService';
import { ExtensionService } from './services/ExtensionService';
import { SkillsService } from './services/SkillsService';
import { AgentHooksService } from './services/security/AgentHooksService';
import { NodeDebugService } from './services/NodeDebugService';

// Register custom protocol for loading Next.js static export files securely
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: {
      secure: true,
      standard: true,
      supportFetchAPI: true,
      corsEnabled: true,
      allowServiceWorkers: true,
    },
  },
]);

// Single instance lock for gravitron:// deep-linking support
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('gravitron', process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  }
} else {
  app.setAsDefaultProtocolClient('gravitron');
}

// Set up the application host
const host = new ApplicationHost();

// Set up execution layer
const backendRegistry = new ExecutionBackendRegistry();
backendRegistry.register(new LocalBackend());
backendRegistry.register(new DockerBackend());

const contextResolver = new ExecutionContextResolver(
  new DefaultProfileResolver(),
  new DefaultEnvironmentResolver(),
  new DefaultWorkingDirectoryResolver(),
  new DefaultShellResolver(),
  new RegistryCapabilityResolver(backendRegistry)
);

const executionPolicyService = new ExecutionPolicyService(app.getPath('userData'));
const policyPipeline = new ExecutionPolicyPipeline();
policyPipeline.addPolicy(new WorkspaceTrustPolicy(executionPolicyService));
policyPipeline.addPolicy(new ShellPolicy());

const executionService = new WorkspaceExecutionService(
  contextResolver,
  policyPipeline,
  backendRegistry
);

// Register services via constructor injection
const windowService = new WindowService();
const eventBroker = new WorkspaceEventBroker(windowService);
const fileWatcherService = new FileWatcherService(eventBroker);
const configService = new ConfigService();

host.getServiceContainer().register(windowService);
host.getServiceContainer().register(new ExternalLinkService(new ElectronShellLauncher()));
host.getServiceContainer().register(executionService);
host.getServiceContainer().register(new MenuService());
host.getServiceContainer().register(configService);

const workspaceService = new WorkspaceService(fileWatcherService, eventBroker);
const nodeDebugService = new NodeDebugService(
  () => host.getServiceContainer().get(ServiceIds.Window),
  executionPolicyService
);
workspaceService.onWorkspaceClosed((workspaceId) => {
  executionService.cleanupWorkspace(workspaceId).catch((err) => {
    console.error(`[main] Failed to cleanup workspace terminals for ${workspaceId}:`, err);
  });
  nodeDebugService.cleanupWorkspace(workspaceId).catch((err) => {
    console.error(`[main] Failed to cleanup debug session for ${workspaceId}:`, err);
  });
});

const intelligenceManager = new IntelligenceManager();
const modelManagerService = new ModelManagerService(windowService);

host.getServiceContainer().register(workspaceService);
host.getServiceContainer().register(intelligenceManager);
host.getServiceContainer().register(modelManagerService);
host.getServiceContainer().register(new GitService(executionPolicyService));
const skillsService = new SkillsService({ executionPolicyService });
const hooksService = new AgentHooksService({ executionPolicyService });
host.getServiceContainer().register(new ExtensionService());
host.getServiceContainer().register(skillsService);
host.getServiceContainer().register(hooksService);
host.getServiceContainer().register(nodeDebugService);

host
  .getServiceContainer()
  .register(
    new AgentIpcService(
      windowService,
      workspaceService,
      executionService,
      intelligenceManager,
      undefined,
      undefined,
      configService,
      modelManagerService,
      undefined,
      executionPolicyService,
      undefined,
      skillsService,
      hooksService
    )
  );

host.getServiceContainer().register(
  new TerminalService(
    () => host.getServiceContainer().get(ServiceIds.Window),
    () => host.getServiceContainer().get(ServiceIds.WorkspaceExecution)
  )
);

host.getServiceContainer().register(
  new TaskService(
    () => host.getServiceContainer().get(ServiceIds.Window),
    () => host.getServiceContainer().get(ServiceIds.WorkspaceExecution),
    executionPolicyService
  )
);

host.getServiceContainer().register(
  new GoogleOAuthService(
    windowService,
    configService
  )
);

host.getServiceContainer().register(
  new UpdateService(windowService, () => {
    const reasons: string[] = [];
    let activeAgentTasks = 0;
    let activeTerminals = 0;
    try {
      const agentSvc = host.getServiceContainer().get<AgentIpcService>(ServiceIds.AgentIpc);
      activeAgentTasks = agentSvc?.getActiveSessionCount?.() || 0;
      if (activeAgentTasks > 0) reasons.push(`${activeAgentTasks} active AI agent task(s)`);
    } catch {
      // Service may not be initialized yet
    }
    try {
      const termSvc = host.getServiceContainer().get<TerminalService>(ServiceIds.Terminal);
      activeTerminals = termSvc?.listSessions?.().length || 0;
      if (activeTerminals > 0) reasons.push(`${activeTerminals} open terminal session(s)`);
    } catch {
      // Service may not be initialized yet
    }
    return {
      hasActiveWork: reasons.length > 0,
      activeAgentTasks,
      activeTerminals,
      activeDebugSessions: 0,
      reasons,
    };
  })
);

const wsServer = new WebSocketTerminalServer(
  () => host.getServiceContainer().get(ServiceIds.WorkspaceExecution),
  8081
);
host.getServiceContainer().register(wsServer);

// Boot
app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    const url = new URL(request.url);
    let decodedPathname: string;

    try {
      decodedPathname = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }

    const frontendRoot = path.resolve(
      app.isPackaged
        ? path.join(process.resourcesPath, 'frontend', 'dist')
        : path.join(app.getAppPath(), '..', 'frontend', 'dist')
    );

    const cleanPathname = decodedPathname.replace(/^\/+|\/+$/g, '');
    let targetRelativePath = cleanPathname;

    if (!targetRelativePath || targetRelativePath === 'index.html') {
      targetRelativePath = 'index.html';
    } else if (targetRelativePath === 'dashboard') {
      targetRelativePath = 'dashboard.html';
    } else if (targetRelativePath === 'dashboard/ide') {
      targetRelativePath = 'dashboard/ide.html';
    } else if (targetRelativePath === 'dashboard/settings') {
      targetRelativePath = 'dashboard/settings.html';
    } else if (targetRelativePath === 'login') {
      targetRelativePath = 'login.html';
    } else if (targetRelativePath === 'register') {
      targetRelativePath = 'register.html';
    } else if (targetRelativePath === 'verify-email') {
      targetRelativePath = 'verify-email.html';
    } else if (targetRelativePath === 'forgot-password') {
      targetRelativePath = 'forgot-password.html';
    } else if (targetRelativePath === 'reset-password') {
      targetRelativePath = 'reset-password.html';
    }

    const candidatePath = path.resolve(frontendRoot, targetRelativePath);

    const isInsideFrontend =
      candidatePath === frontendRoot || candidatePath.startsWith(frontendRoot + path.sep);

    if (!isInsideFrontend) {
      return new Response('Bad Request', { status: 400 });
    }

    const resolveStaticFile = (): string | null => {
      try {
        if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
          return candidatePath;
        }
        const htmlCandidate = `${candidatePath}.html`;
        if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
          return htmlCandidate;
        }
        const dirIndexCandidate = path.join(candidatePath, 'index.html');
        if (fs.existsSync(dirIndexCandidate) && fs.statSync(dirIndexCandidate).isFile()) {
          return dirIndexCandidate;
        }
      } catch {
        // Ignore filesystem errors and return 404 below
      }
      return null;
    };

    const resolvedFile = resolveStaticFile();
    if (!resolvedFile) {
      return new Response('Not Found', { status: 404 });
    }

    return net.fetch(pathToFileURL(resolvedFile).toString()).catch(() => {
      return new Response('Not Found', { status: 404 });
    });
  });

  host.start();

  // Forward cold-start deep-link once the main window finishes loading
  const initialDeepLink = process.argv.find((arg) => arg.startsWith('gravitron://'));
  if (initialDeepLink) {
    const win = windowService.getMainWindow();
    if (win) {
      win.webContents.once('did-finish-load', () => {
        setTimeout(() => {
          windowService.broadcast('ag:deep-link', initialDeepLink);
        }, 350);
      });
    } else {
      setTimeout(() => {
        windowService.broadcast('ag:deep-link', initialDeepLink);
      }, 2000);
    }
  }
});

app.on('second-instance', (_event, commandLine) => {
  const mainWindow = windowService.getMainWindow();
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
    const deepLink = commandLine.find((arg) => arg.startsWith('gravitron://'));
    if (deepLink) {
      windowService.broadcast('ag:deep-link', deepLink);
    }
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

let isQuitting = false;
app.on('before-quit', (event) => {
  if (isQuitting) return;
  event.preventDefault();
  isQuitting = true;

  const exitTimeout = setTimeout(() => {
    app.exit(0);
  }, 4000);

  host
    .stop()
    .catch((err) => {
      console.error('[main] Error during shutdown cleanup:', redactSensitiveText(err));
    })
    .finally(() => {
      clearTimeout(exitTimeout);
      app.exit(0);
    });
});
