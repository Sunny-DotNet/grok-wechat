/**
 * Fixed MCP address baked into the plugin. Installers do not change it.
 * The repository owner replaces this one placeholder after deploying the
 * shared Worker, before any marketplace submission.
 */
export const PLACEHOLDER_MCP_URL = "https://grok-wechat.example.invalid/mcp";

export function resourceUrl(origin: string): string {
  return `${origin.replace(/\/$/, "")}/mcp`;
}
