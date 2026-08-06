import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { VirtualFileSystem, type AccessContext, type MountConfig } from '@agentvfs/core';
import {
  LocalDirProvider,
  ScopedLocalDirProvider,
  type ScopeStrategy,
} from '@agentvfs/provider-fs';

const directMountConfigSchema = z
  .object({
    kind: z.literal('direct').default('direct'),
    id: z.string().min(1),
    prefix: z.string(),
    rootDir: z.string().min(1),
    readonly: z.boolean().optional(),
    hidden: z.boolean().optional(),
    promoteTarget: z.boolean().optional(),
    scopeBy: z.enum(['actor', 'actor-scope', 'root-session', 'tenant']).optional(),
    scopeTag: z.string().optional(),
  })
  .strict();

const overlayLayerConfigSchema = z
  .object({
    id: z.string().min(1),
    rootDir: z.string().min(1),
    readonly: z.boolean().optional(),
    promoteTarget: z.boolean().optional(),
    scopeBy: z.enum(['actor', 'actor-scope', 'root-session', 'tenant']).optional(),
    scopeTag: z.string().optional(),
  })
  .strict();

const overlayMountConfigSchema = z
  .object({
    kind: z.literal('overlay'),
    id: z.string().min(1),
    prefix: z.string(),
    writePolicy: z.enum(['edit-in-place-or-upper', 'copy-on-write', 'upper-only']).optional(),
    hidden: z.boolean().optional(),
    layers: z.array(overlayLayerConfigSchema).min(1),
  })
  .strict();

export const mcpVfsConfigSchema = z
  .object({
    privateSalt: z.string().min(1).default('agentvfs-local-dev-salt'),
    context: z
      .object({
        workspaceId: z.string().min(1).default('default-workspace'),
        principalId: z.string().min(1).default('local-user'),
        principalKind: z.enum(['user', 'agent', 'service']).default('user'),
        tenantId: z.string().optional(),
        scopeId: z.string().nullable().optional(),
        rootSessionId: z.string().optional(),
      })
      .default({
        workspaceId: 'default-workspace',
        principalId: 'local-user',
        principalKind: 'user',
      }),
    mounts: z.array(z.union([directMountConfigSchema, overlayMountConfigSchema])).min(1),
  })
  .strict();

export type McpVfsFileConfig = z.infer<typeof mcpVfsConfigSchema>;

function buildFsProvider(
  id: string,
  rootDir: string,
  baseDir: string,
  salt: string,
  readonly?: boolean,
  scopeBy?: ScopeStrategy,
) {
  const resolvedRoot = path.isAbsolute(rootDir) ? rootDir : path.resolve(baseDir, rootDir);
  if (scopeBy) {
    return new ScopedLocalDirProvider({
      id,
      rootDir: resolvedRoot,
      salt,
      scopeBy,
      readonly,
    });
  }
  return new LocalDirProvider({
    id,
    rootDir: resolvedRoot,
    readonly,
    createRootIfMissing: !readonly,
  });
}

export async function loadVfsFromConfigFile(configPath: string): Promise<{
  vfs: VirtualFileSystem;
  defaultContext: AccessContext;
}> {
  const absConfig = path.resolve(configPath);
  const baseDir = path.dirname(absConfig);
  const raw = JSON.parse(await fs.readFile(absConfig, 'utf8'));
  const parsed = mcpVfsConfigSchema.parse(raw);

  const mounts: MountConfig[] = parsed.mounts.map((mount) => {
    if (mount.kind === 'overlay') {
      return {
        kind: 'overlay',
        id: mount.id,
        prefix: mount.prefix,
        writePolicy: mount.writePolicy,
        hidden: mount.hidden,
        layers: mount.layers.map((layer) => ({
          id: layer.id,
          provider: buildFsProvider(
            `${mount.id}:${layer.id}`,
            layer.rootDir,
            baseDir,
            parsed.privateSalt,
            layer.readonly && !layer.promoteTarget,
            layer.scopeBy,
          ),
          readonly: layer.readonly,
          promoteTarget: layer.promoteTarget,
          scopeTag: layer.scopeTag,
        })),
      };
    }

    return {
      kind: 'direct',
      id: mount.id,
      prefix: mount.prefix,
      provider: buildFsProvider(
        mount.id,
        mount.rootDir,
        baseDir,
        parsed.privateSalt,
        mount.readonly && !mount.promoteTarget,
        mount.scopeBy,
      ),
      readonly: mount.readonly,
      hidden: mount.hidden,
      promoteTarget: mount.promoteTarget,
      scopeTag: mount.scopeTag,
    };
  });

  const vfs = new VirtualFileSystem({ mounts });
  const defaultContext: AccessContext = {
    workspaceId: parsed.context.workspaceId,
    principal: {
      kind: parsed.context.principalKind,
      id: parsed.context.principalId,
    },
    tenantId: parsed.context.tenantId,
    scopeId: parsed.context.scopeId ?? null,
    rootSessionId: parsed.context.rootSessionId ?? 'default-session',
  };

  return { vfs, defaultContext };
}
