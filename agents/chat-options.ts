const profiles = [
  'read-only-apps',
  'read-only-github',
  'offline-pr-review',
  'offline-workspace-worktree',
  'source-workspace-worktree',
  'workspace-pr-fix',
  'project-source-worktree',
  'project-agent',
] as const;
type Profile = (typeof profiles)[number];
export function isChatProfile(value: unknown): value is Profile {
  return profiles.some((profile) => profile === value);
}

type Request = {
  profile: Profile;
  workflow: string;
  model?: string;
  reasoningEffort?: string;
  timeoutMs?: number;
};

function permissions(request: Request) {
  return {
    readOnlyTask: ['read-only-apps', 'read-only-github', 'offline-pr-review'].includes(
      request.profile,
    ),
    githubOnlyRead: request.profile === 'read-only-github',
    networkAccess: false,
    offlineReadOnly: request.profile === 'offline-pr-review',
    offlineWorktree: ['offline-workspace-worktree', 'source-workspace-worktree'].includes(
      request.profile,
    ),
    appReadWorktree: request.profile === 'source-workspace-worktree',
    offlineBotRuns:
      request.profile === 'offline-workspace-worktree' && request.workflow === 'pr-bot-fix',
  };
}

export function continuationOptions(request: Request) {
  return {
    ...(request.workflow === 'client-case-review'
      ? { model: request.model, timeoutMs: request.timeoutMs }
      : {}),
    ...permissions(request),
  };
}

export function startOptions(request: Request) {
  return {
    ...(request.model === undefined ? {} : { model: request.model }),
    ...(request.reasoningEffort === undefined ? {} : { reasoningEffort: request.reasoningEffort }),
    ...(request.timeoutMs !== undefined &&
    (request.profile === 'project-agent' ||
      [
        'client-case-review',
        'client-case-check',
        'client-page-update',
        'client-page-check',
      ].includes(request.workflow))
      ? { timeoutMs: request.timeoutMs }
      : {}),
    ...permissions(request),
    ...(request.profile === 'project-agent' ? { peerChatReads: true } : {}),
    auditTrace: request.workflow === 'pr-review-supervisor',
    fixWriter: request.profile === 'workspace-pr-fix',
    projectSourceWorktree: request.profile === 'project-source-worktree',
  };
}
