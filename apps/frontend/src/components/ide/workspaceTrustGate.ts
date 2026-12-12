const pendingWorkspaceIds = new Set<string>();

export function markWorkspaceTrustPending(workspaceId: string): void {
  if (workspaceId) pendingWorkspaceIds.add(workspaceId);
}

export function resolveWorkspaceTrustPending(workspaceId: string): void {
  pendingWorkspaceIds.delete(workspaceId);
}

export function isWorkspaceTrustPending(workspaceId: string): boolean {
  return pendingWorkspaceIds.has(workspaceId);
}
