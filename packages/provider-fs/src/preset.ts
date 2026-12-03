import {
  VirtualFileSystem,
  type AccessPolicy,
  type MountConfig,
  type OverlayWritePolicy,
} from '@agentvfs/core';
import { LocalDirProvider } from './local-dir-provider.js';
import {
  ScopedLocalDirProvider,
  type ScopedQuotas,
  type ScopeStrategy,
} from './scoped-local-dir-provider.js';

export interface AgentWorkspaceVfsConfig {
  /** Salt for HMAC hashing of isolated actor/session directories. */
  privateSalt: string;
  /** Optional `.session/` hidden session scratch layer shared across parent & child agents via rootSessionId. */
  scratch?: {
    rootDir: string;
    prefix?: string;
    quotas?: Partial<ScopedQuotas>;
  };
  /** Private upper layer isolated per actor (or actor + scope). */
  privateLayer: {
    rootDir: string;
    scopeBy?: ScopeStrategy;
    quotas?: Partial<ScopedQuotas>;
  };
  /** Shared lower layer. Defaults to readonly for ordinary Write/Edit and enabled for explicit Promote. */
  sharedLayer: {
    rootDir: string;
    writable?: boolean;
    allowPromote?: boolean;
  };
  /** Overlay write policy for root workspace overlay. Defaults to 'edit-in-place-or-upper'. */
  writePolicy?: OverlayWritePolicy;
  /** Additional direct or overlay mounts (e.g., read-only skills/, docs/, or custom heterogeneous providers). */
  extraMounts?: readonly MountConfig[];
  policy?: AccessPolicy;
  /** Optional sandbox path prefixes to strip automatically (e.g. ['/workspace/work/']). */
  pathStripPrefixes?: readonly string[];
}

export interface AgentWorkspaceVfsBundle {
  vfs: VirtualFileSystem;
  scratchProvider?: ScopedLocalDirProvider;
  privateProvider: ScopedLocalDirProvider;
  sharedProvider: LocalDirProvider;
}

/**
 * Turnkey preset composing a classic 3-tier Agent workspace VFS from local directories:
 * 1. `.session/` hidden scratch space isolated by `(workspaceId, rootSessionId)`
 * 2. `/` root Overlay: `private` upper layer shadowing `shared` lower layer
 * 3. Any extra read-only or heterogeneous mounts (e.g. `skills/`, `sources/*`)
 */
export function createAgentWorkspaceVfs(config: AgentWorkspaceVfsConfig): AgentWorkspaceVfsBundle {
  const privateProvider = new ScopedLocalDirProvider({
    id: 'private',
    rootDir: config.privateLayer.rootDir,
    salt: config.privateSalt,
    scopeBy: config.privateLayer.scopeBy ?? 'actor-scope',
    quotas: config.privateLayer.quotas,
  });

  const sharedWritable = config.sharedLayer.writable ?? false;
  const sharedAllowPromote = config.sharedLayer.allowPromote ?? true;
  const sharedProvider = new LocalDirProvider({
    id: 'shared',
    rootDir: config.sharedLayer.rootDir,
    // Keep underlying provider writable if either direct writes or explicit Promote is enabled;
    // the Overlay layer's `readonly` flag enforces that ordinary Write/Edit cannot mutate shared.
    readonly: !sharedWritable && !sharedAllowPromote,
    createRootIfMissing: true,
  });

  const mounts: MountConfig[] = [
    {
      kind: 'overlay',
      id: 'workspace',
      prefix: '',
      writePolicy: config.writePolicy ?? 'edit-in-place-or-upper',
      layers: [
        {
          id: 'private',
          provider: privateProvider,
          readonly: false,
          promoteTarget: true,
          scopeTag: 'private',
        },
        {
          id: 'shared',
          provider: sharedProvider,
          readonly: !sharedWritable,
          promoteTarget: sharedAllowPromote,
          scopeTag: 'shared',
        },
      ],
    },
  ];

  let scratchProvider: ScopedLocalDirProvider | undefined;
  if (config.scratch) {
    scratchProvider = new ScopedLocalDirProvider({
      id: 'session-scratch',
      rootDir: config.scratch.rootDir,
      salt: config.privateSalt,
      scopeBy: 'root-session',
      quotas: config.scratch.quotas,
    });
    mounts.push({
      kind: 'direct',
      id: 'scratch',
      prefix: config.scratch.prefix ?? '.session',
      provider: scratchProvider,
      readonly: false,
      hidden: true,
      promoteTarget: false,
      scopeTag: 'scratch',
    });
  }

  if (config.extraMounts) {
    mounts.push(...config.extraMounts);
  }

  const vfs = new VirtualFileSystem({
    mounts,
    policy: config.policy,
    pathStripPrefixes: config.pathStripPrefixes,
  });

  return {
    vfs,
    scratchProvider,
    privateProvider,
    sharedProvider,
  };
}
