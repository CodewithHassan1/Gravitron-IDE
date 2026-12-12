import { AgentProtocol } from '@ag/protocol';
import { ToolImplementation, ToolResult } from '../AgentTool';

export class ReadFileTool implements ToolImplementation {
  public readonly definition = {
    name: 'read_file',
    description: 'Read the contents of a file in the workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'The path of the file to read, relative to the workspace root.',
        },
      },
      required: ['path'],
    },
    riskLevel: 'read' as const,
  };

  public async execute(
    args: { path: string },
    bridge: AgentProtocol.IAgentCapabilityBridge,
    context: AgentProtocol.AgentCapabilityContext
  ): Promise<ToolResult> {
    try {
      const content = await bridge.readFile(context, args.path);
      // Truncate to 8000 characters if it's too large
      if (content.length > 8000) {
        const inspected = content.substring(0, 8000);
        const lineCount = inspected.length === 0 ? 0 : inspected.split(/\r\n|\n|\r/).length - (/\r?\n$|\r$/.test(inspected) ? 1 : 0);
        if (lineCount > 0) context.onFileAnalyzed?.({ relativePath: args.path.replace(/\\/g, '/'), lineStart: 1, lineEnd: lineCount });
        return {
          content: inspected,
          truncated: true,
          originalSize: content.length,
        };
      }
      const lineCount = content.length === 0 ? 0 : content.split(/\r\n|\n|\r/).length - (/\r?\n$|\r$/.test(content) ? 1 : 0);
      if (lineCount > 0) context.onFileAnalyzed?.({ relativePath: args.path.replace(/\\/g, '/'), lineStart: 1, lineEnd: lineCount });
      return {
        content,
        truncated: false,
      };
    } catch (e: any) {
      throw e; // Handled by ToolRegistry or AgentSession
    }
  }
}
