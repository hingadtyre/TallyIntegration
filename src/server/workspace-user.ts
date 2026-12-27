export interface WorkspaceUser {
  role: 'owner' | 'viewer' | 'local';
  username: string;
}

export const localWorkspaceUser: WorkspaceUser = { role: 'local', username: 'Local workspace' };
