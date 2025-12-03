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
  console.error("ERROR: OPENAI_API_KEY не задан в .env");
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
          "Ты помощник-разработчик. У тебя есть доступ к MCP-инструментам. " +
          "Если нужно читать/редактировать файлы или запускать команды, используй доступные tools.",
      },
    ];
  }

  /**
   * Подключение к MCP-серверу по stdio.
   * @param {string} command - команда (например 'npx' или 'node')
   * @param {string[]} args - аргументы команды
   */
  async connect(command, args) {
    console.log(`Запускаю MCP-сервер: ${command} ${args.join(" ")}`);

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
      "Подключен MCP-сервер. Доступные инструменты:",
      this.mcpTools.map((t) => t.name).join(", ") || "(нет)"
    );
  }

  /**
   * Преобразуем MCP tools -> OpenAI tools (function calling)
   */
  buildOpenAITools() {
    return this.mcpTools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || "",
        // MCP уже отдаёт JSON Schema, его можно скормить как parameters
        parameters: tool.inputSchema || {
          type: "object",
          properties: {},
        },
      },
    }));
  }

  /**
   * Главный цикл обработки одного запроса пользователя:
   * - отправляем user-вопрос + tools в OpenAI
   * - модель либо отвечает текстом, либо вызывает один или несколько tools
   * - если были tool_calls — вызываем MCP tools и снова идём в модель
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

      // Если модель решила вызвать MCP-tool
      if (toolCalls.length > 0 && this.client) {
        this.messages.push(msg); // сохраняем сообщение с tool_calls

        for (const call of toolCalls) {
          const toolName = call.function.name;
          let toolArgs;
          try {
            toolArgs = call.function.arguments
              ? JSON.parse(call.function.arguments)
              : {};
          } catch (e) {
            console.error("✖ Ошибка MCP tools/call:", e);
            console.error("Не удалось распарсить arguments для tool call.");
            continue;
          }

          console.log(
            `→ Модель вызывает MCP tool: ${toolName}(${JSON.stringify(
              toolArgs
            )})`
          );

          const result = await this.client.request(
            {
              method: "tools/call",
              params: {
                name: toolName,
                // MCP ожидает поле `arguments`, иначе схема валидации видит undefined
                arguments: toolArgs,
              },
            },
            CallToolResultSchema
          );
          console.log(result.content);
          // Для простоты: отдаём модельке результат как JSON-строку
          const resultText = JSON.stringify(result.content);

          this.messages.push({
            role: "tool",
            tool_call_id: call.id,
            name: toolName,
            content: resultText,
          });
        }

        // После выполнения всех tool_calls — новый заход цикла,
        // модель теперь получит и результаты инструментов.
        continue;
      }

      // Если tools не вызывались — это финальный ответ
      if (msg.content) {
        console.log("\nАссистент:");
        console.log(msg.content);
      } else {
        console.log("\nАссистент (пустой ответ, возможно только tool_calls?)");
      }

      this.messages.push(msg);
      break;
    }
  }

  /**
   * Интерфейс командной строки (REPL)
   */
  async chatLoop() {
    console.log("MCP ассистент запущен. Пиши вопрос или 'exit' для выхода.");

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const ask = () => {
      rl.question("\nТы: ", async (line) => {
        const text = line.trim();
        if (text === "" ) {
          return ask();
        }
        if (text.toLowerCase() === "exit" || text.toLowerCase() === "quit") {
          console.log("Выход.");
          await this.cleanup();
          rl.close();
          return;
        }

        try {
          await this.processQuery(text);
        } catch (e) {
          console.error("Ошибка при обработке запроса:", e);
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

// ======== Точка входа ========

async function main() {
  // Ожидаем: node agent.js <command> [args...]
  if (process.argv.length < 3) {
    console.log(
      "Использование:\n" +
        "  node agent.js <command> [args...]\n\n" +
        "Пример (filesystem сервер):\n" +
        "  node agent.js npx -y @modelcontextprotocol/server-filesystem /home/pi/project\n\n" +
        "Пример (shell сервер):\n" +
        "  node agent.js npx -y @modelcontextprotocol/server-shell\n"
    );
    process.exit(1);
  }

  const command = process.argv[2];
  const args = process.argv.slice(3);

  const assistant = new MCPAssistant();

  // Корректный выход по Ctrl+C
  process.on("SIGINT", async () => {
    console.log("\nПолучен SIGINT, выходим...");
    await assistant.cleanup();
    process.exit(0);
  });

  try {
    await assistant.connect(command, args);
    await assistant.chatLoop();
  } catch (e) {
    console.error("Фатальная ошибка:", e);
    await assistant.cleanup();
    process.exit(1);
  }
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main();
}

