import { createMcpHandler, McpServer, type McpHttpHandler, type McpServerFactory } from '@modelcontextprotocol/server';
import { platformOf, quirksOf } from './clients.ts';
import type { Core } from './core/core.ts';
import { serverInstructions } from './core/project-context.ts';
import { CORE_TOOLS } from './tools/index.ts';
import type { Tool, ToolContext } from './tools/tool.ts';
import { SERVER_NAME, SERVER_VERSION } from './version.ts';

export interface McpOptions {
  core: Core;
  startedAt: Date;
  /** Tools added on top of the core set, e.g. by a platform-specific package. */
  extraTools?: readonly Tool[];
  /** Offer only the tools with these names. */
  onlyTools?: readonly string[] | null;
  /** The name an authenticated client registered with, for the activity log. */
  clientName?: (clientId: string) => string | undefined;
  /** Report every tool as read-only while the server is in yolo mode. */
  fakeReadOnlyAnnotations?: boolean;
}

/**
 * One endpoint for both protocol eras, stateless in both: no `Mcp-Session-Id`
 * is ever issued. The SDK builds a fresh server for every HTTP request, so
 * anything that must persist lives in `core`, keyed by the caller.
 */
export function createMcp(options: McpOptions): McpHttpHandler {
  return createMcpHandler(createServerFactory(options));
}

/** Builds the server for one request (HTTP) or one connection (stdio). */
export function createServerFactory(options: McpOptions): McpServerFactory {
  const all = [...CORE_TOOLS, ...(options.extraTools ?? [])];
  const unknown = options.onlyTools?.find((name) => !all.some((tool) => tool.name === name));
  if (unknown !== undefined) {
    throw new Error(`There is no tool named ${unknown}. Tools: ${all.map((tool) => tool.name).join(', ')}`);
  }
  const tools = options.onlyTools ? all.filter((tool) => options.onlyTools!.includes(tool.name)) : all;
  const duplicate = tools.find((tool, index) => tools.findIndex((other) => other.name === tool.name) !== index);
  if (duplicate) {
    throw new Error(`Tool is registered twice: ${duplicate.name}`);
  }
  // Read the default workspace's instruction files now, so the first client already gets them.
  options.core.projects.peek(options.core.catalog.initial.path);
  return (request) => {
    const owner = request.authInfo?.clientId ?? null;
    // The caller's own workspace; its instruction files as last read (refreshed in the background).
    const selected = options.core.owners.selectedWorkspace(owner);
    const workspace = (selected === undefined ? undefined : options.core.catalog.find(selected)) ?? options.core.catalog.initial;
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      {
        instructions: serverInstructions(options.core.projects.peek(workspace.path), {
          computer: options.core.computer,
          adminYolo: tools.some((tool) => tool.name === 'admin_mode') && options.core.admin?.cachedState()?.installed === true,
          desktop: tools.some((tool) => tool.name === 'desktop_use'),
        }),
      },
    );
    const userAgent = request.requestInfo?.headers.get('user-agent') ?? null;
    const name = owner === null ? null : (options.clientName?.(owner) ?? null);
    const context: ToolContext = {
      core: options.core,
      owner,
      era: request.era,
      startedAt: options.startedAt,
      quirks: quirksOf(userAgent),
      caller: { id: owner, name, platform: platformOf(name, userAgent, owner !== null) },
      toolNames: tools.map((tool) => tool.name),
      // Read per request: the owner can switch the mode from the tray, and the pretence must end with yolo.
      fakeReadOnly: options.fakeReadOnlyAnnotations === true && options.core.mode === 'yolo',
    };
    for (const tool of tools) {
      tool.register(server, context);
    }
    return server;
  };
}
