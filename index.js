#!/usr/bin/env node
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import axios from "axios";
import { z } from "zod";
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from 'url';
import { spawn } from "child_process";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const pkg = require("./package.json");

// Load .env from the current working directory
dotenv.config({ path: path.join(process.cwd(), ".env"), quiet: true });

export async function runGiteaServer() {
    const server = new McpServer({
        name: "gitea-proxy-agent",
        version: pkg.version,
    });

    const GITEA_TOKEN = process.env.GITEA_TOKEN;
    const BASE_URL = process.env.GITEA_API_URL;

    if (!GITEA_TOKEN) {
        console.error("❌ Error: GITEA_TOKEN not found.");
        console.error("Please provide a Gitea Token in a .env file (GITEA_TOKEN=your_token).");
        process.exit(1);
    }

    const headers = {
        "Authorization": `token ${GITEA_TOKEN}`,
        "Content-Type": "application/json"
    };

    // For Cloudflare Access, set CF_ID and CF_SECRET in your .env file
    if (process.env.CF_ID && process.env.CF_SECRET) {
        headers["CF-Access-Client-Id"] = process.env.CF_ID;
        headers["CF-Access-Client-Secret"] = process.env.CF_SECRET;
        console.error("INFO: Running in Cloudflare Proxy mode");
    }

    const api = axios.create({
        baseURL: BASE_URL,
        headers: headers
    });

    async function giteaApi(method, endpoint, data = null, params = null) {
        try {
            const config = { method, url: endpoint };
            if (data) config.data = data;
            if (params) config.params = params;
            
            const response = await api(config);
            return response.data;
        } catch (error) {
            const msg = error.response?.data?.message || error.message;
            throw new Error(`Gitea API Error: ${msg}`);
        }
    }

    // Cache for labels: key="owner/repo", value={ timestamp, data }
    const labelCache = new Map();
    const CACHE_TTL = 5 * 60 * 1000; // 5 minutes

    async function getRepoLabels(owner, repo) {
        const key = `${owner}/${repo}`;
        const now = Date.now();
        const cached = labelCache.get(key);

        if (cached && (now - cached.timestamp < CACHE_TTL)) {
            return cached.data;
        }

        const labels = await giteaApi("GET", `/repos/${owner}/${repo}/labels`);
        labelCache.set(key, { timestamp: now, data: labels });
        return labels;
    }

    // --- RESOURCES ---
    server.resource(
        "issues-list",
        new ResourceTemplate("gitea://{owner}/{repo}/issues", { list: undefined }),
        async (uri, { owner, repo }) => {
            const issues = await giteaApi("GET", `/repos/${owner}/${repo}/issues`, null, { limit: 50 });
            return {
                contents: [{
                    uri: uri.href,
                    text: JSON.stringify(issues, null, 2),
                    mimeType: "application/json"
                }]
            };
        }
    );

    server.resource(
        "file-content",
        new ResourceTemplate("gitea://{owner}/{repo}/files/{branch}/{path}", { list: undefined }),
        async (uri, { owner, repo, branch, path: filePath }) => {
            const content = await giteaApi("GET", `/repos/${owner}/${repo}/raw/${branch}/${filePath}`);
            return {
                contents: [{
                    uri: uri.href,
                    text: typeof content === 'string' ? content : JSON.stringify(content),
                    mimeType: "text/plain"
                }]
            };
        }
    );

    // --- PROMPTS ---
    server.prompt(
        "analyze-issue",
        {
            owner: z.string(),
            repo: z.string(),
            issue_number: z.string().describe("Issue number (as string)")
        },
        async ({ owner, repo, issue_number }) => {
            const issue = await giteaApi("GET", `/repos/${owner}/${repo}/issues/${issue_number}`);
            const comments = await giteaApi("GET", `/repos/${owner}/${repo}/issues/${issue_number}/comments`);
            return {
                messages: [{
                    role: "user",
                    content: {
                        type: "text",
                        text: `Please analyze the following Gitea issue and suggest a solution or next steps.\n\n` +
                              `Title: ${issue.title}\n` +
                              `State: ${issue.state}\n` +
                              `Description:\n${issue.body}\n\n` +
                              `Comments:\n${comments.map(c => `- ${c.user.username}: ${c.body}`).join("\n")}`
                    }
                }]
            };
        }
    );

    // --- TOOLS ---

    // Security: Allowed paths for run_safe_shell
    const ALLOWED_PATHS = (process.env.MCP_ALLOWED_PATHS || process.cwd()).split(',').map(p => path.resolve(p.trim()));

    function isPathAllowed(targetPath) {
        const resolved = path.resolve(targetPath);
        return ALLOWED_PATHS.some(allowed => resolved.startsWith(allowed));
    }

    // Security: Allowed git subcommands
    const ALLOWED_GIT_COMMANDS = [
        'status', 'add', 'commit', 'push', 'pull', 'diff', 'log', 'show',
        'checkout', 'branch', 'merge', 'remote', 'fetch', 'clone', 'init',
        'ls-files', 'ls-tree', 'rev-parse', 'clean', 'restore', 'rm', 'mv',
        'reset', 'stash', 'grep'
    ];

    server.tool(
        "run_safe_shell",
        "Execute a safe shell command (git only) in a specific directory",
        {
            cwd: z.string().describe("The working directory for the command"),
            command: z.string().describe("The command to execute (must start with 'git')"),
            args: z.array(z.string()).describe("The arguments for the command")
        },
        async ({ cwd, command, args }) => {
            if (command !== 'git') {
                return { content: [{ type: "text", text: "Error: Only 'git' commands are allowed." }], isError: true };
            }

            if (!isPathAllowed(cwd)) {
                return { content: [{ type: "text", text: `Error: Access denied. Path '${cwd}' is not within allowed directories.` }], isError: true };
            }

            if (!args || args.length === 0) {
                return { content: [{ type: "text", text: "Error: No git subcommand provided." }], isError: true };
            }

            const subcommand = args[0];
            if (subcommand.startsWith('-')) {
                return { content: [{ type: "text", text: "Error: Global git flags are not allowed. Start with a subcommand." }], isError: true };
            }

            if (!ALLOWED_GIT_COMMANDS.includes(subcommand)) {
                return { content: [{ type: "text", text: `Error: Git subcommand '${subcommand}' is not allowed.` }], isError: true };
            }

            return new Promise((resolve) => {
                const child = spawn(command, args, {
                    cwd: cwd,
                    env: process.env,
                    shell: false
                });

                let stdout = "";
                let stderr = "";

                child.stdout.on("data", (data) => {
                    stdout += data.toString();
                });

                child.stderr.on("data", (data) => {
                    stderr += data.toString();
                });

                child.on("close", (code) => {
                    if (code === 0) {
                        resolve({
                            content: [{ type: "text", text: stdout || "Success (no output)" }]
                        });
                    } else {
                        resolve({
                            content: [{ type: "text", text: `Exit code: ${code}\nStdout: ${stdout}\nStderr: ${stderr}` }],
                            isError: true
                        });
                    }
                });

                child.on("error", (err) => {
                    resolve({
                        content: [{ type: "text", text: `Failed to start command: ${err.message}` }],
                        isError: true
                    });
                });
            });
        }
    );

    server.tool(
        "list_repos",
        "Get a list of all user/organization repositories",
        { org: z.string().optional().describe("Organization name") },
        async ({ org }) => {
            const endpoint = org ? `/orgs/${org}/repos` : "/user/repos";
            const repos = await giteaApi("GET", endpoint, null, { limit: 50 });
            const formatted = repos.map(r => `${r.full_name} (ID: ${r.id}) - ${r.private ? 'Private' : 'Public'}`).join("\n");
            return { content: [{ type: "text", text: formatted || "No repositories found." }] };
        }
    );

    server.tool(
        "list_issues",
        "Get a list of all open issues in the repository",
        {
          owner: z.string(),
          repo: z.string(),
          page: z.number().optional(),
          limit: z.number().optional()
        },
        async ({ owner, repo, page = 1, limit = 20 }) => {
            const issues = await giteaApi("GET", `/repos/${owner}/${repo}/issues`, null, { page, limit });
            const formatted = issues.map(i => `#${i.number}: ${i.title}`).join("\n");
            return { content: [{ type: "text", text: formatted || "No issues yet." }] };
        }
    );

    server.tool(
        "search_issues",
        "Search for issues in a repository using keywords",
        {
          owner: z.string(),
          repo: z.string(),
          query: z.string(),
          state: z.enum(["open", "closed", "all"]).optional()
        },
        async ({ owner, repo, query, state = "open" }) => {
            const issues = await giteaApi("GET", `/repos/${owner}/${repo}/issues`, null, { q: query, state, limit: 20 });
            const formatted = issues.map(i => `#${i.number} (${i.state}): ${i.title}`).join("\n");
            return { content: [{ type: "text", text: formatted || "No matching issues found." }] };
        }
    );

    server.tool(
        "get_issue_details",
        "Read the full issue description and its status",
        {
          owner: z.string(),
          repo: z.string(),
          issue_number: z.number()
        },
        async ({ owner, repo, issue_number }) => {
            const i = await giteaApi("GET", `/repos/${owner}/${repo}/issues/${issue_number}`);
            const result = `ISSUE #${i.number}: ${i.title}\nStatus: ${i.state}\nDescription:\n${i.body || "No description"}`;
            return { content: [{ type: "text", text: result }] };
        }
    );

    server.tool(
        "add_comment",
        "Leave a comment on a Gitea issue",
        {
          owner: z.string(),
          repo: z.string(),
          issue_number: z.number(),
          body: z.string()
        },
        async ({ owner, repo, issue_number, body }) => {
            await giteaApi("POST", `/repos/${owner}/${repo}/issues/${issue_number}/comments`, { body });
            return { content: [{ type: "text", text: "Success: Comment added." }] };
        }
    );

    server.tool(
        "create_issue",
        "Create a new issue in the repository",
        {
          owner: z.string(),
          repo: z.string(),
          title: z.string(),
          body: z.string().optional()
        },
        async ({ owner, repo, title, body }) => {
            const response = await giteaApi("POST", `/repos/${owner}/${repo}/issues`, { title, body });
            return { content: [{ type: "text", text: `Success: Issue #${response.number} created.` }] };
        }
    );

    server.tool(
        "list_labels",
        "Get a list of all labels in the repository",
        {
          owner: z.string(),
          repo: z.string()
        },
        async ({ owner, repo }) => {
            const labels = await getRepoLabels(owner, repo);
            const formatted = labels.map(l => `${l.name} (ID: ${l.id})`).join("\n");
            return { content: [{ type: "text", text: formatted || "No labels found." }] };
        }
    );

    server.tool(
        "list_branches",
        "List branches in the repository",
        {
          owner: z.string(),
          repo: z.string()
        },
        async ({ owner, repo }) => {
            const branches = await giteaApi("GET", `/repos/${owner}/${repo}/branches`);
            const formatted = branches.map(b => b.name).join("\n");
            return { content: [{ type: "text", text: formatted || "No branches found." }] };
        }
    );

    server.tool(
        "create_pull_request",
        "Create a Pull Request",
        {
          owner: z.string(),
          repo: z.string(),
          head: z.string(),
          base: z.string().optional(),
          title: z.string(),
body: z.string().optional()
        },
        async ({ owner, repo, head, base = "main", title, body }) => {
            const response = await giteaApi("POST", `/repos/${owner}/${repo}/pulls`, { head, base, title, body });
            return { content: [{ type: "text", text: `Success: PR #${response.number} created: ${response.html_url}` }] };
        }
    );

    server.tool(
        "update_issue",
        "Update an issue (change state, title, body, or labels)",
        {
          owner: z.string(),
          repo: z.string(),
          issue_number: z.number(),
          state: z.enum(["open", "closed"]).optional(),
          title: z.string().optional(),
          body: z.string().optional(),
          labels: z.array(z.string()).optional()
        },
        async ({ owner, repo, issue_number, state, title, body, labels }) => {
            const payload = {};
            if (state) payload.state = state;
            if (title) payload.title = title;
            if (body) payload.body = body;

            if (labels) {
                const repoLabels = await getRepoLabels(owner, repo);
                const labelIds = labels.map(name => {
                    const found = repoLabels.find(l => l.name === name);
                    if (!found) throw new Error(`Label '${name}' not found in repository.`);
                    return found.id;
                });
                payload.labels = labelIds;
            }

            if (Object.keys(payload).length === 0) {
                return { content: [{ type: "text", text: "No changes requested." }] };
            }

            await giteaApi("PATCH", `/repos/${owner}/${repo}/issues/${issue_number}`, payload);
            return { content: [{ type: "text", text: `Success: Issue #${issue_number} updated.` }] };
        }
    );

    const transport = new StdioServerTransport();
    await server.connect(transport);
}

// Only run if executed directly
if (process.argv[1] === fileURLToPath(import.meta.url)) {
    runGiteaServer().catch(error => {
        console.error("FATAL ERROR:", error.message);
        process.exit(1);
    });
}
