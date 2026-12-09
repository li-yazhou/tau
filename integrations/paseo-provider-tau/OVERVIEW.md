Registers the local Tau TypeScript Agent Harness as a Paseo coding agent provider over the Agent Client Protocol (ACP).

The server entry calls `runAcpProvider` to launch `packages/cli/src/surfaces/acp.ts` over stdio JSON-RPC 2.0. Tau streams reasoning chunks, assistant text, and tool call status updates back to Paseo, and bridges its Fail-Closed approval policy to Paseo permission prompts (`session/request_permission`).

Setup requires Node.js 22 or newer, a local Tau checkout with its dependencies present, an API key in the Tau `.env` file or daemon environment (`OLLAMA_API_KEY` or `OPENAI_API_KEY`), and Paseo 0.18.1 or newer on macOS or Linux. Set `TAU_ROOT` to override the default checkout path or `TAU_ACP_BIN` to point to a custom executable.

The provider runs Tau locally inside each Paseo workspace directory. Tau reads workspace files, requires explicit approval for edits and non-readonly shell commands (with automatic pre-write backups under `.tau/backups/`), permanently blocks physical file deletion, and sends prompts only to the configured OpenAI-compatible model endpoint.
