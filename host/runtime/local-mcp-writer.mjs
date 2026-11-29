/** Adapt native MCP config edits to the local registry without rewriting remote credentials. */
export function createLocalMcpWriter({ remote, readLocal, writeLocal, validate, idFor }) {
  return {
    ...(remote.enabled ? remote.writer : {}),
    async getConfigForEdit() {
      const local = readLocal();
      const snapshot = remote.snapshot();
      return {
        config: {mcpServers:{...local.mcpServers,...snapshot.config.mcpServers}},
        serverIdsByName: {
          ...Object.fromEntries(Object.keys(local.mcpServers).map(name=>[name,idFor(name)])),
          ...Object.fromEntries(snapshot.display.servers.map(row=>[row.serverIdentifier,row.id])),
        },
      };
    },
    async setConfig(next) {
      if (!next || typeof next !== 'object' || Array.isArray(next) || !Object.hasOwn(next, 'mcpServers') ||
          !next.mcpServers || typeof next.mcpServers !== 'object' || Array.isArray(next.mcpServers)) {
        throw new Error('Expected {mcpServers:{...}}');
      }
      const servers = Object.create(null);
      const existingRemote = remote.snapshot().config.mcpServers;
      for (const [name,config] of Object.entries(next.mcpServers)) {
        if (Object.hasOwn(existingRemote, name)) {
          if (JSON.stringify(existingRemote[name]) !== JSON.stringify(config)) throw new Error('Edit this remote MCP server in Connect Apps.');
          continue;
        }
        if (config && typeof config === 'object' && 'url' in config) throw new Error('Add remote HTTP MCP servers in Connect Apps; this tool currently supports local command servers.');
        servers[name]=config;
      }
      await writeLocal(validate({mcpServers:servers}));
    },
  };
}
