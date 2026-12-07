# Orbis for Breezell

Use Orbis Gateway to read and continue existing conversations from local Breezell workspaces open on Windows. Breezell owns each conversation and handles model selection and execution. [Breezell plugin API](https://github.com/BreezellCode/BreezellCode/blob/main/plugins/docs/api.md#chat)

## Enable the agent

1. Install Breezell desktop and sign in. In **Orbis Host → Agent**, enable **Breezell**. Host installs its bundled extension and configures the local connection.
2. Open a local workspace and approve Breezell's first-use prompts for reading and sending chat messages. Breezell saves both permissions for the extension. Model selection and tool approval ask for their permissions only when first used. Other local workspaces, including ones opened later, connect automatically using these permissions. You can change the permissions in **Breezell → Box → Plugins**.
3. Pair Host with the updated Gateway, filter by **Breezell**, and select an existing conversation. Use **在 Host 上打开** to attach and load recent history, or send a text message to continue the conversation.

The bridge covers open local folders and saved local multi-root workspaces, with up to 32 workspaces connected at once and 200 top-level conversations per workspace. Open a closed workspace in Breezell to make its conversations available again. Breezell's public plugin API returns conversations for the current editor window. [Chat API](https://github.com/BreezellCode/BreezellCode/blob/main/plugins/docs/chat.md) · [Permissions](https://github.com/BreezellCode/BreezellCode/blob/main/plugins/docs/permissions.md)

Gateway can load recent history, send text and workspace images, stream replies, stop the current reply, select a model and mode for later messages in that Gateway session, open a session in Breezell, and respond to Breezell tool approval prompts. Breezell may ask you to grant model selection the first time Gateway loads its model list, and asks for approval permission when a tool approval is first handled remotely. For the conversation currently open in Breezell, its model and mode pickers reflect selections sent by Gateway. Other conversations keep their own selections. New conversations are still handled in Breezell. If the connection is interrupted during a send, check the conversation before retrying.

## Build and test

The Windows Host runtime packager bundles the VSIX. The extension and Host authenticate one another over a loopback WebSocket before exchanging conversation data. Each workspace maintains its own connection. Host routes session commands using an ID derived from the canonical workspace and native conversation ID.

Run `npm run typecheck` and `npx vitest run packages/host/src/breezell-backend.test.ts` from the repository root. The test runs the actual extension and local transport against a simulated editor API. For native verification, enable the Agent, grant the read and send permissions, open two local workspaces, then check the Gateway catalog, streaming, stop, and permission revocation with a disposable conversation.
