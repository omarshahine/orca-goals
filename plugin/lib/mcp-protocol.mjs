// A small JSON-RPC 2.0 stdio MCP server: initialize, tools/list, tools/call (KTD2).
import { createInterface } from 'node:readline'

export const PROTOCOL_VERSION = '2025-06-18'

// tools: [{ name, description, inputSchema, handler(args) -> string | object }]
// refuse() -> why no tool may run now, or null. It is asked before each call.
export function createServer({ name, version, tools, instructions = null, refuse = () => null }) {
  const byName = new Map(tools.map((t) => [t.name, t]))

  async function handle(msg) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && msg.id !== undefined ? { jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'invalid request' } } : null
    }
    const { id, method, params } = msg
    const isNote = id === undefined
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name, version },
          ...(instructions ? { instructions } : {}),
        },
      }
    }
    if (isNote) return null
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } }
    }
    if (method === 'tools/call') {
      const tool = byName.get(params?.name)
      if (!tool) return { jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool: ${params?.name}` } }
      const refused = refuse()
      if (refused) return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: refused }] } }
      try {
        const out = await tool.handler(params?.arguments || {})
        const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2)
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }
      } catch (err) {
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(err && err.message ? err.message : err) }] } }
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } }
  }

  function listen(input = process.stdin, output = process.stdout) {
    const rl = createInterface({ input })
    rl.on('line', async (line) => {
      if (!line.trim()) return
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n')
        return
      }
      const res = await handle(msg)
      if (res) output.write(JSON.stringify(res) + '\n')
    })
    return rl
  }

  return { handle, listen }
}
