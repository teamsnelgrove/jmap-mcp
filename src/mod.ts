import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import JamClient from "jmap-jam";

import deno from "../deno.json" with { type: "json" };
import { registerEmailTools } from "./tools/email.ts";
import { registerEmailSubmissionTools } from "./tools/submission.ts";
import { formatError } from "./utils.ts";

const JMAPConfigSchema = z.object({
  sessionUrl: z.string().url().describe("JMAP server session URL"),
  bearerToken: z.string().min(1).describe("Bearer token for authentication"),
  accountId: z.string().optional().describe(
    "Account ID (will be auto-detected if not provided)",
  ),
});

/**
 * Rewrite the Authorization header to Basic on every outgoing request.
 *
 * Some JMAP servers accept an app password only over Basic. Stalwart is one:
 * a Bearer request carrying a valid app password is rejected with 401, and
 * its API keys — which are bearer tokens — deliberately cannot reach JMAP
 * mail. jmap-jam builds `Bearer ${bearerToken}` in its constructor and offers
 * no hook to change the scheme, so the swap happens at the fetch boundary.
 *
 * Only requests that already carry an Authorization header are rewritten, so
 * the credential can never reach a request jmap-jam did not authenticate.
 */
const useBasicAuth = (credentials: string) => {
  const header = `Basic ${btoa(credentials)}`;
  const inner = globalThis.fetch;

  globalThis.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    if (!headers.has("Authorization")) return inner(input, init);

    headers.set("Authorization", header);
    return inner(input, { ...init, headers });
  };
};

const getJMAPConfig = () => {
  const sessionUrl = Deno.env.get("JMAP_SESSION_URL");
  const bearerToken = Deno.env.get("JMAP_BEARER_TOKEN");
  const basicAuth = Deno.env.get("JMAP_BASIC_AUTH");
  const accountId = Deno.env.get("JMAP_ACCOUNT_ID");

  if (!sessionUrl || (!bearerToken && !basicAuth)) {
    throw new Error(
      "Missing required environment variables: JMAP_SESSION_URL and one of JMAP_BEARER_TOKEN or JMAP_BASIC_AUTH",
    );
  }

  if (basicAuth) {
    if (!basicAuth.includes(":")) {
      throw new Error(
        'JMAP_BASIC_AUTH must be in "username:password" form',
      );
    }

    useBasicAuth(basicAuth);
  }

  return JMAPConfigSchema.parse({
    sessionUrl,
    // jmap-jam rejects an empty bearerToken, but when JMAP_BASIC_AUTH is set
    // the header it builds from this is replaced before the request goes out.
    bearerToken: bearerToken ?? "unused",
    accountId,
  });
};

const createJAMClient = (config: z.infer<typeof JMAPConfigSchema>) => {
  return new JamClient({
    sessionUrl: config.sessionUrl,
    bearerToken: config.bearerToken,
  });
};

const createServer = async () => {
  const server = new McpServer({
    name: "jmap",
    version: deno.version,
  });

  const config = getJMAPConfig();
  const jam = createJAMClient(config);
  const session = await jam.session;

  // A rejected login can arrive either way: as a session with no accounts at
  // all (Stalwart answers an unauthenticated request with 200 and an empty
  // list) or as one with no account map. Checking both here keeps the failure
  // from surfacing as a TypeError out of getPrimaryAccount().
  if (!session.accounts || Object.keys(session.accounts).length === 0) {
    throw new Error(
      "The JMAP session contains no accounts, which usually means the credentials were rejected.",
    );
  }

  const accountId = config.accountId || await jam.getPrimaryAccount();
  const account = session.accounts[accountId];

  if (!account) {
    throw new Error(
      `No account "${accountId}" in the JMAP session. Available: ${
        Object.keys(session.accounts).join(", ")
      }`,
    );
  }

  if ("urn:ietf:params:jmap:mail" in session.capabilities) {
    registerEmailTools(server, jam, accountId, account.isReadOnly);
    console.warn("Registered urn:ietf:params:jmap:mail tools");

    if (
      "urn:ietf:params:jmap:submission" in session.capabilities &&
      !account.isReadOnly
    ) {
      registerEmailSubmissionTools(server, jam, accountId);
      console.warn("Registered urn:ietf:params:jmap:submission tools");
    } else {
      console.warn(
        "JMAP mail submission capabilities not supported or is read only, email submission tools will not be available",
      );
    }
  } else {
    throw new Error(
      "JMAP mail capabilities not supported but required for this server",
    );
  }

  return server;
};

const main = async () => {
  const transport = new StdioServerTransport();

  let server: McpServer;
  try {
    server = await createServer();
  } catch (error) {
    console.error("JMAP connection failed:", formatError(error));
    console.error(
      "Please check your JMAP_SESSION_URL and JMAP_BEARER_TOKEN (or JMAP_BASIC_AUTH) environment variables.",
    );
    Deno.exit(1);
  }

  await server.connect(transport);
  console.warn("JMAP MCP Server running on stdio");
};

if (import.meta.main) {
  main().catch((error) => {
    console.error("Fatal error in main():", error);
    Deno.exit(1);
  });
}
