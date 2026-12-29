export type ToolKind = 'shell' | 'edit' | 'read' | 'other';

const KINDS: Record<string, ToolKind> = {
  bash: 'shell', powershell: 'shell', shell: 'shell', local_shell: 'shell', execute_command: 'shell', run_command: 'shell',
  edit: 'edit', create: 'edit', apply_patch: 'edit', str_replace_editor: 'edit',
  write_file: 'edit', edit_file: 'edit', create_file: 'edit',
  view: 'read', grep: 'read', rg: 'read', glob: 'read', read_file: 'read', view_file: 'read',
};

/** Exact names only: "create_issue" edits no file, and "write_bash" is input for a running command. */
export function toolKind(name: string): ToolKind {
  return KINDS[name.toLowerCase()] ?? 'other';
}
