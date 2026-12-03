import {
  etagFromBytes,
  MemoryProvider,
  VfsError,
  VirtualFileSystem,
  type AccessContext,
  type ProviderCapabilities,
  type ProviderEntry,
  type VfsProvider,
} from 'agentvfs';

interface KnowledgeRecord {
  id: string;
  title: string;
  ownerTeam: string;
  body: string;
}

/**
 * Minimal custom heterogeneous VfsProvider projecting structured records
 * (e.g., from a database, REST API, Notion, or CMS) as read-only virtual Markdown files.
 */
class VirtualCatalogProvider implements VfsProvider {
  readonly id: string;
  readonly kind = 'virtual-api' as const;
  readonly capabilities: ProviderCapabilities = {
    read: true,
    write: false,
    delete: false,
    list: true,
    metadataOnly: true,
    byteRange: true,
    cas: false,
    binary: false,
    directories: true,
  };

  private readonly byPath = new Map<string, { record: KnowledgeRecord; bytes: Uint8Array; etag: string }>();

  constructor(id: string, records: readonly KnowledgeRecord[]) {
    this.id = id;
    const encoder = new TextEncoder();
    for (const record of records) {
      const relPath = `${record.ownerTeam}/${record.id}.md`;
      const markdown = `---\nid: ${record.id}\nteam: ${record.ownerTeam}\n---\n\n# ${record.title}\n\n${record.body}\n`;
      const bytes = encoder.encode(markdown);
      this.byPath.set(relPath, { record, bytes, etag: etagFromBytes(bytes) });
    }
  }

  async stat(relPath: string, _ctx: AccessContext): Promise<ProviderEntry | null> {
    if (relPath === '') return { relPath: '', kind: 'directory', readonly: true };
    const hit = this.byPath.get(relPath);
    if (hit) {
      return {
        relPath,
        kind: 'file',
        size: hit.bytes.byteLength,
        etag: hit.etag,
        mimeType: 'text/markdown',
        providerFileId: hit.record.id,
        readonly: true,
      };
    }
    const prefix = `${relPath}/`;
    for (const key of this.byPath.keys()) {
      if (key.startsWith(prefix)) return { relPath, kind: 'directory', readonly: true };
    }
    return null;
  }

  async list(relDir: string, _ctx: AccessContext): Promise<ProviderEntry[]> {
    const prefix = relDir ? `${relDir}/` : '';
    const map = new Map<string, ProviderEntry>();
    for (const [key, item] of this.byPath.entries()) {
      if (relDir && !key.startsWith(prefix)) continue;
      const rest = relDir ? key.slice(prefix.length) : key;
      const slash = rest.indexOf('/');
      if (slash >= 0) {
        const dirRel = relDir ? `${relDir}/${rest.slice(0, slash)}` : rest.slice(0, slash);
        if (!map.has(dirRel)) map.set(dirRel, { relPath: dirRel, kind: 'directory', readonly: true });
      } else {
        map.set(key, {
          relPath: key,
          kind: 'file',
          size: item.bytes.byteLength,
          etag: item.etag,
          mimeType: 'text/markdown',
          providerFileId: item.record.id,
          readonly: true,
        });
      }
    }
    return [...map.values()].sort((a, b) => a.relPath.localeCompare(b.relPath));
  }

  async read(relPath: string, _ctx: AccessContext) {
    const hit = this.byPath.get(relPath);
    if (!hit) throw new VfsError('VFS_NOT_FOUND', `Record not found: "${relPath}".`);
    return {
      bytes: new Uint8Array(hit.bytes),
      entry: {
        relPath,
        kind: 'file' as const,
        size: hit.bytes.byteLength,
        etag: hit.etag,
        mimeType: 'text/markdown',
        providerFileId: hit.record.id,
        readonly: true,
      },
    };
  }
}

async function main() {
  const localNotes = new MemoryProvider({
    id: 'workspace-notes',
    initialFiles: { 'notes/todo.md': '- Review pricing policy\n- Ship AgentVFS v1' },
  });
  const catalog = new VirtualCatalogProvider('saas-catalog', [
    { id: 'pricing-2026', ownerTeam: 'finance', title: '2026 Enterprise Pricing', body: 'Seat price starts at $49/mo.' },
    { id: 'sla-gold', ownerTeam: 'ops', title: 'Gold Tier SLA', body: '99.95% uptime guarantee.' },
  ]);

  const vfs = new VirtualFileSystem({
    mounts: [
      { id: 'root', prefix: '', provider: localNotes },
      { id: 'catalog', prefix: 'sources/catalog', provider: catalog, readonly: true },
    ],
  });

  const ctx: AccessContext = {
    workspaceId: 'demo-ws',
    principal: { kind: 'agent', id: 'assistant-1' },
  };

  // Agent sees local notes AND virtual SaaS records under one unified tree!
  const allMd = await vfs.glob(ctx, '**/*.md');
  console.log('Unified Glob **/*.md:', allMd.matches.map((m) => `${m.logicalPath} [${m.providerKind}]`));

  const grepHits = await vfs.grep(ctx, '99\\.95%|pricing', { caseSensitive: false });
  console.log('Cross-source Grep matches:', grepHits.matches.map((m) => `${m.logicalPath}:${m.line}: ${m.text}`));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
