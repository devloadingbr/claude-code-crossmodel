// The agent works freely. Review the diff before committing and use --worktree
// for a separate checkout.
export function defaultPolicy() {
  return { permission: { '*': 'allow' } };
}
