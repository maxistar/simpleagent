import dotenv from "dotenv";
import readline from "node:readline";
import OpenAI from "openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  ListToolsResultSchema,
  CallToolResultSchema,
} from "@modelcontextprotocol/sdk/types.js";

dotenv.config();

const openaiApiKey = process.env.OPENAI_API_KEY;
if (!openaiApiKey) {
  console.error("FEHLER: OPENAI_API_KEY nicht in .env gesetzt");
  process.exit(1);
}

const openaiModel = process.env.OPENAI_MODEL || "gpt-4o-mini";
const openai = new OpenAI({ apiKey: openaiApiKey });

class MCPAssistant {
  constructor() {
    /** @type {Client | null} */
    this.client = null;
    /** @type {StdioClientTransport | null} */
    this.transport = null;
    /** @type {Array<any>} */
    this.mcpTools = [];
    /** @type {Array<any>} */
    this.messages = [
      {
        role: "system",
        content:
          "Du bist ein Entwicklerassistent. Du hast Zugriff auf MCP-Tools. " +
          "Wenn du Dateien lesen/bearbeiten oder Befehle ausführen musst, verwende die verfügbaren Tools.",
      },
    ];
  }

  /**
   * Verbindung zum MCP-Server über stdio.
   * @param {string} command - Befehl (z. B. 'npx' oder 'node')
   * @param {string[]} args - Befehlsargumente
   */
  async connect(command, args) {
    console.log(`Starte MCP-Server: ${command} ${args.join(" ")}`);

    this.transport = new StdioClientTransport({
      command,
      args,
    });

    this.client = new Client(
      {
        name: "node-mcp-assistant",
        version: "0.1.0",
      },
      {
        capabilities: {},
      }
    );

    await this.client.connect(this.transport);

    const toolsResponse = await this.client.request(
      { method: "tools/list" },
      ListToolsResultSchema
    );

    this.mcpTools = toolsResponse.tools || [];
    console.log(
      "MCP-Server verbunden. Verfügbare Tools:",
      this.mcpTools.map((t) => t.name).join(", ") || "(keine)"
    );
  }

  /**
   * Konvertieren von MCP-Tools -> OpenAI-Tools (Funktionsaufruf)
   */
  buildOpenAITools() {
    return this.mcpTools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        // MCP gibt bereits JSON-Schema zurück, das kann als Parameter verwendet werden
        parameters: tool.inputSchema || {
          type: "object",
          properties: {},
        },
      },
    }));
  }

  /**
   * Hauptverarbeitungsschleife für eine Benutzeranfrage:
   * - senden der Benutzerfrage + Tools an OpenAI
   * - das Modell antwortet entweder mit Text oder ruft eines oder mehrere Tools auf
   * - wenn Tool-Calls vorhanden sind – rufen wir MCP-Tools auf und gehen erneut zum Modell
   */
  async processQuery(userText) {
    this.messages.push({ role: "user", content: userText });

    const toolsForModel = this.buildOpenAITools();

    while (true) {
      const completion = await openai.chat.completions.create({
        model: openaiModel,
        messages: this.messages,
        tools: toolsForModel.length > 0 ? toolsForModel : undefined,
        tool_choice: "auto",
      });

      const msg = completion.choices[0].message;
      const toolCalls = msg.tool_calls || [];

      // Falls das Modell entschieden hat, ein MCP-Tool aufzurufen
      if (toolCalls.length > 0 && this.client) {
        this.messages.push(msg); // speichern der Nachricht mit Tool-Calls

        for (const call of toolCalls) {
          const toolName = call.function.name;
          let toolArgs;
          try {
            toolArgs = call.function.arguments
              ? JSON.parse(call.function.arguments)
              : {};
          } catch (e) {
            console.error("✖ Fehler bei MCP tools/call:", e);
            console.error("Konnte die Argumente für den Tool-Call nicht parsen.");
            continue;
          }

          console.log(
            `→ Modell ruft MCP-Tool auf: ${toolName}(${JSON.stringify(
              toolArgs
            )})`
          );

          const result = await this.client.request(
            {
              method: "tools/call",
              params: {
                name: toolName,
                // MCP erwartet das Feld `arguments`, sonst sieht das Validierungsschema undefined
                arguments: toolArgs,
              },
            },
            CallToolResultSchema
          );
          console.log(result.content);
          // Zur Vereinfachung: Geben Sie das Ergebnis als JSON-String an das Modell zurück
          const resultText = JSON.stringify(result.content);

          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: toolName,
            content: resultText,
          });
        }

        // Nach der Ausführung aller Tool-Calls – neuer Schleifendurchgang,
        // das Modell erhält jetzt auch die Ergebnisse der Werkzeuge.
        continue;
      }

      // Wenn keine Tools aufgerufen wurden – ist dies die endgültige Antwort
      if (msg.content) {
        console.log("\nAssistent:");
        console.log(msg.content);
      } else {
        console.log("\nAssistent (leere Antwort, vielleicht nur Tool-Calls?)");
      }

      this.messages.push(msg);
      break;
    }
  }

  /**
   * Kommandozeilenoberfläche (REPL)
   */
  async chatLoop() {
    console.log("MCP-Assistent gestartet. Stelle eine Frage oder 'exit', um zu beenden.");

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const ask = () => {
      rl.question("\nDu: ", async (line) => {
        const text = line.trim();
        if (text === "" ) {
          return ask();
        }
        if (text.toLowerCase() === "exit" || text.toLowerCase() === "quit") {
          console.log("Beenden.");
          await this.cleanup();
          rl.close();
          return;
        }

        try {
          await this.processQuery(text);
        } catch (e) {
          console.error("Fehler bei der Verarbeitung der Anfrage:", e);
        }

        ask();
      });
    };

    ask();
  }

  async cleanup() {
    if (this.transport) {
      await this.transport.close();
    }
  }
}

// ======== Einstiegspunkt ========

async function main() {
  // Erwartet: node agent.js <command> [args...]
  if (process.argv.length < 3) {
    console.log(
      "Benutzung:\n" +
        "  node agent.js <command> [args...]\n\n" +
        "Beispiel (Dateisystemserver):\n" +
        "  node agent.js npx -y @modelcontextprotocol/server-filesystem /home/pi/project\n\n" +
        "Beispiel (Shell-Server):\n" +
        "  node agent.js npx -y @modelcontextprotocol/server-shell\n"
    );
    process.exit(1);
  }

  const command = process.argv[2];
  const args = process.argv.slice(3);

  const assistant = new MCPAssistant();

  // Korrektes Beenden mit Ctrl+C
  process.on("SIGINT", async () => {
    console.log("\nReceived SIGINT, exiting...");
    await assistant.cleanup();
    process.exit(0);
  });

  try {
    await assistant.connect(command, args);
    await assistant.chatLoop();
  } catch (e) {
    console.error("Fatales Fehler:", e);
    await assistant.cleanup();
    process.exit(1);
  }
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}
