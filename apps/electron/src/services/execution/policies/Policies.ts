import { ExecutionContext } from '@ag/protocol';
import { IExecutionPolicy } from './IExecutionPolicyPipeline';
import { ExecutionPolicyService } from '../../security/ExecutionPolicyService';

export class WorkspaceTrustPolicy implements IExecutionPolicy {
  constructor(private readonly executionPolicyService?: ExecutionPolicyService) {}

  public validate(context: ExecutionContext): void {
    if (!this.executionPolicyService) {
      return;
    }
    const workspaceId = context.workspaceId;
    if (!workspaceId || !workspaceId.trim()) {
      throw new Error(
        'Execution policy violation: Missing workspace identity; local host execution blocked.'
      );
    }

    const policy = this.executionPolicyService.getWorkspacePolicy(workspaceId);
    if (this.executionPolicyService.isPolicyStoreCorrupt()) {
      throw new Error(
        'Execution policy violation: Stored workspace trust policy is malformed; failing closed.'
      );
    }
    if (
      policy.trustState === 'restricted' ||
      this.executionPolicyService.isPathWithinRestrictedWorkspace(workspaceId)
    ) {
      throw new Error(
        `Execution policy violation: Workspace '${workspaceId}' is in Restricted mode; local host execution is blocked.`
      );
    }
    const effectiveCwd = context.cwd || (context as any).workingDirectory;
    if (
      effectiveCwd &&
      this.executionPolicyService.isPathWithinRestrictedWorkspace(effectiveCwd)
    ) {
      throw new Error(
        `Execution policy violation: Working directory '${effectiveCwd}' is inside a Restricted workspace; local host execution is blocked.`
      );
    }
  }
}

export class ShellPolicy implements IExecutionPolicy {
  public validate(context: ExecutionContext): void {
    if (!context.shell || !context.shell.executable) {
      throw new Error('Execution policy violation: Missing shell executable');
    }
  }
}

export class ExecutionLimitPolicy implements IExecutionPolicy {
  public validate(context: ExecutionContext): void {
    // ProcessManager enforces concurrent slot limits per workspace.
  }
}
