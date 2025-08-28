import express, { Request, Response } from "express";
import cors from "cors";
import { randomUUID } from "node:crypto";
import "dotenv/config";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

// Import business tools
import { analyzeRepositoryStructure } from "./tools/analyze-repository.js";
import { readRepositoryFile } from "./tools/read-file.js";

// Session storage (stateless HTTP with header-based session management)
interface Session {
  id: string;
  server: Server;
  createdAt: Date;
  lastActivity: Date;
}

const sessions = new Map<string, Session>();

function createMCPServer(): Server {
  const server = new Server(
    { name: "GitHub-MCP", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  const tools: Tool[] = [
    {
      name: analyzeRepositoryStructure.name,
      description: analyzeRepositoryStructure.description,
      inputSchema: analyzeRepositoryStructure.parameters as any
    },
    {
      name: readRepositoryFile.name,
      description: readRepositoryFile.description,
      inputSchema: readRepositoryFile.parameters as any
    }
  ];

  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  
  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const { name, arguments: args } = request.params as any;
    
    switch (name) {
      case "analyze_repository_structure":
        return await analyzeRepositoryStructure.run(args) as CallToolResult;
      case "read_repository_file":
        return await readRepositoryFile.run(args) as CallToolResult;
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  });

  return server;
}

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(cors({ origin: "*" }));
app.use(express.json({ limit: "10mb" }));

// Health check endpoint
app.get("/health", (_req: Request, res: Response) => {
  res.json({
    status: "healthy",
    transport: "streamable-http",
    activeSessions: sessions.size,
    serverInfo: {
      name: "GitHub-MCP",
      version: "1.0.0"
    }
  });
});

// Main MCP endpoint: POST /mcp (JSON-RPC)
app.all("/mcp", async (req: Request, res: Response) => {
  const sessionIdHeader = req.headers["mcp-session-id"] as string | undefined;
  const method = req.method.toUpperCase();

  if (method === "POST") {
    const body = req.body;
    if (!body) {
      return res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32600, message: "Empty body" },
        id: null
      });
    }

    // Ignore notifications (like notifications/initialized)
    const isNotification = (body.id === undefined || body.id === null) && 
                          typeof body.method === "string" && 
                          body.method.startsWith("notifications/");
    
    if (isNotification) {
      if (sessionIdHeader && sessions.has(sessionIdHeader)) {
        sessions.get(sessionIdHeader)!.lastActivity = new Date();
      }
      return res.status(204).end();
    }

    // Initialize/session management
    const isInit = body.method === "initialize";
    let session: Session | undefined;
    
    if (sessionIdHeader && sessions.has(sessionIdHeader)) {
      session = sessions.get(sessionIdHeader)!;
      session.lastActivity = new Date();
    } else if (isInit) {
      const newId = randomUUID();
      const server = createMCPServer();
      session = {
        id: newId,
        server,
        createdAt: new Date(),
        lastActivity: new Date()
      };
      sessions.set(newId, session);
      res.setHeader("Mcp-Session-Id", newId);
    } else {
      return res.status(400).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "No session and not initialize" },
        id: null
      });
    }

    // Handle core methods
    if (body.method === "initialize") {
      return res.json({
        jsonrpc: "2.0",
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "GitHub-MCP", version: "1.0.0" }
        },
        id: body.id
      });
    }

    if (body.method === "tools/list") {
      const tools = [
        {
          name: analyzeRepositoryStructure.name,
          description: analyzeRepositoryStructure.description,
          inputSchema: analyzeRepositoryStructure.parameters
        },
        {
          name: readRepositoryFile.name,
          description: readRepositoryFile.description,
          inputSchema: readRepositoryFile.parameters
        }
      ];
      return res.json({ jsonrpc: "2.0", result: { tools }, id: body.id });
    }

    if (body.method === "tools/call") {
      try {
        const { name, arguments: args } = body.params;
        let result: any;
        
        switch (name) {
          case "analyze_repository_structure":
            result = await analyzeRepositoryStructure.run(args);
            break;
          case "read_repository_file":
            result = await readRepositoryFile.run(args);
            break;
          default:
            throw new Error(`Unknown tool: ${name}`);
        }
        
        return res.json({ jsonrpc: "2.0", result, id: body.id });
      } catch (error) {
        return res.json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: error instanceof Error ? error.message : "Internal error"
          },
          id: body.id
        });
      }
    }

    return res.status(400).json({
      jsonrpc: "2.0",
      error: { code: -32601, message: `Method not found: ${body.method}` },
      id: body.id
    });
  }

  return res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32600, message: "Method Not Allowed" },
    id: null
  });
});

// Start server (Streamable HTTP mode)
app.listen(PORT, () => {
  console.log(`🚀 GitHub MCP Server running at http://localhost:${PORT}`);
  console.log(`📡 MCP endpoint: http://localhost:${PORT}/mcp`);
  console.log(`💚 Health check: http://localhost:${PORT}/health`);
  console.log(`\n🔧 Available tools:`);
  console.log(`   • analyze_repository_structure - Analyze GitHub repository structure`);
  console.log(`   • read_repository_file - Read files from GitHub repository`);
});

// Clean up old sessions periodically
setInterval(() => {
  const now = new Date();
  for (const [id, session] of sessions.entries()) {
    const timeSinceLastActivity = now.getTime() - session.lastActivity.getTime();
    if (timeSinceLastActivity > 30 * 60 * 1000) { // 30 minutes
      sessions.delete(id);
    }
  }
}, 5 * 60 * 1000); // Check every 5 minutes