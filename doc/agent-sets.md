# Agent sets

An agent set is a named collection of agent configuration. It holds an `AGENTS.md` file, skills, remote MCP servers
and API keys. The orchestrator stores sets in its [database](storage.md). The agent in a box reads the `AGENTS.md` file
and the skills from files in its home directory, and the orchestrator writes these files from the sets. The
orchestrator gives the MCP servers to the agent through the [agent protocol](acp.md). The API keys go into the
environment of a box as placeholders.

## The global set and named sets

Each set belongs to one [user](users.md). Each user has one global set, which the orchestrator creates at the first
use. The global set applies to every box of its owner, and the user cannot delete it.

More sets can be added in the dashboard. A set has a display name, an optional `AGENTS.md`, any number of skills, up
to 20 MCP servers and up to 20 API keys.

A box has an ordered list of named sets. The user selects the list when the [box is created](boxes.md), and can change
it on the details page of the box. A new set goes to the end of the list. To change the order, the user removes a set
and adds it again. The global set is never in the list, because every box gets it. A box with an empty list gets the
global set alone.

## Merging

A box always gets the global set. The orchestrator merges the sets of the list over the global set, in the order of the
list. The kinds of content merge differently:

- The `AGENTS.md` files are joined in the order of the merge, with a blank line between two files.
- A skill is addressed by its name. A skill of a set replaces a skill with the same name of the global set or of an
  earlier set. Inside one set, a skill of the set replaces a skill from its repositories. A skill from an earlier
  repository of the set replaces a skill from a later repository.
- An MCP server is addressed by its name. An MCP server of a set replaces an MCP server with the same name of the global
  set or of an earlier set.
- An API key is addressed by its environment variable. An API key of a set replaces an API key with the same variable
  of the global set or of an earlier set.

The editor of a named set shows the merge of the global set and this set under "Merged result".

## Skills

A skill is a directory with a `SKILL.md` file. The file needs YAML front matter with a `name` and a `description`. The
description is the only thing the agent sees before it decides to read the skill. A skill without front matter is not
loaded at all. The user can also invoke a skill in the composer by typing its name after a slash.

Skill names must be lowercase letters, digits, and dashes, start with a letter or digit, and be 64 characters or fewer.
A name is fixed once the skill exists. To rename a skill, delete it and add it again.

A set holds at most 100 skills. An `AGENTS.md` or one skill's content may be at most 100,000 characters.

## Skills from repositories

A set can also take skills from Git repositories, for example a Claude plugin repository. Such a skill can have more
files than its `SKILL.md`, for example references or scripts.

A repository is added by its HTTPS URL. A branch, a tag, or a full commit hash is optional. Without one, the default
branch is used. To change the URL or the branch, remove the repository and add it again.

The orchestrator pulls a repository when it is added, once a day, and when the user selects the pull button. Each
directory with a `SKILL.md` file is one skill, at any depth. The directory name is the skill name. A `SKILL.md` at the
root gets the name of the repository. The orchestrator copies the full directory, but no links.

Private repositories on `github.com` use the GitHub [credential](credentials.md) of the owner of the set.

When a pull fails, the editor shows the error on the repository. The skills of the last good pull stay in use.

A set takes skills from at most 20 repositories, and the orchestrator takes at most 100 skills from one repository.

## MCP servers

An MCP server gives the agent more tools. MCP is the Model Context Protocol, and a remote MCP server answers it over
HTTP. Boxes supports remote MCP servers with the Streamable HTTP transport only. Boxes does not support MCP servers that
run as a local process in the box, or MCP servers with the older SSE transport.

Each MCP server has a name, a URL, and an authentication method. The name must be lowercase letters, digits, and dashes,
and it can have at most 32 characters. The name, the URL and the authentication method are fixed. To change one of
them, delete the MCP server and add it again.

The URL must use `https`. An MCP server without secrets can also use `http`, because the egress proxy puts secrets only
into `https` requests. An MCP server can have a private address. An authorization server must have a public address,
unless it is on the host of the MCP server. The URL must not name a loopback, link-local or reserved address. The
[egress proxy](egress.md) always allows the host and the port of an MCP server.

The egress proxy and the OAuth login trust the [upstream CA](egress.md#upstream-cas) of the host of an MCP server with
`https`.

An MCP server uses a bearer token, custom headers, an OAuth login, or no authentication. An MCP server has at most 20
custom headers, and a header value can have at most 4096 characters. A header value is literal or secret, and an
`Authorization` header must be secret. The orchestrator stores a bearer token and each secret value with the MCP
server, and a box gets only a placeholder, as for a [credential](credentials.md#the-path-of-a-credential-into-a-box).

For an OAuth login, the user starts the login in the dashboard and logs in at the authorization server of the MCP
server. The orchestrator then stores the token and keeps it fresh. The agent gets an MCP server with an OAuth login only
after the first login. When a refresh fails or the MCP server refuses the token, the orchestrator marks the login as
failing with the reason, and the user logs in again.

Many authorization servers accept the orchestrator as a client without a registration by the user. For the other
authorization servers, for example GitHub, the user registers a client at the authorization server, for example a
GitHub App. The registration needs the redirect URI `<dashboard origin>/oauth/callback`. The dashboard then asks for
the client ID and the optional client secret.

## API keys

An API key authenticates a service without a [credential](credentials.md) in Boxes, for example OpenRouter. Each key
has three fields:

- **Environment variable**: the name of the variable that holds the placeholder in each box with the set, for example
  `OPENROUTER_API_KEY`. The orchestrator refuses a name that Boxes or the box image sets itself, e.g., `GH_TOKEN` or
  `PATH`. The name is fixed. To change it, delete the key and add it again.
- **Hosts**: the hosts the proxy sends the key to. A host is an exact name, e.g., `openrouter.ai`, or a name that starts
  with `*.`. The name `*.example.com` includes `api.example.com`, but it does not include `example.com` or
  `a.b.example.com`, and a host can end in a port, as in an [egress profile](egress-profiles.md#modes-and-hosts).
- **Key**: the secret. To change only the hosts, leave it empty.

The placeholder has the same prefix and the same length as the key, so a client that checks the format of its key
accepts the placeholder. The prefix is the start of the key up to and including the last `-` or `_`, but each part
between two separators can have only up to eight lowercase letters or digits. For example, the prefix of
`sk-or-v1-0a1b2c…` is `sk-or-v1-`, and the prefix of `sk-proj-AbC_dEf…` is `sk-proj-`, because `AbC` has uppercase
letters. The orchestrator fills the rest of the placeholder with random characters, so the placeholder has no part of
the secret. A new key with a different prefix or length gets a new placeholder.

The [egress proxy](egress.md) replaces the placeholder in any header of a request to one of the hosts. The egress proxy
always allows the hosts of the API keys of the agent sets of a box. For a host with a private certificate authority,
add an [upstream CA](egress.md#upstream-cas).

The opencode harness has no credential of its own and runs on these keys. It can always run, because some of its models
need no key. A box without a set with a key for a provider gets no models of this provider.

## File installation into a box

At each box start, the [file service](files.md) in the box installs the merged set into the home, in the layout of each
[harness](glossary.md), together with the [built-in skills](skills.md). Files that the agent wrote stay.

The practical effects:

- Changes to a set and changes to the list of a box reach the box the next time the box starts. A running box keeps
  what it has. A new secret or a new OAuth login of an MCP server applies without a restart of the box. A new API key
  with the same prefix and length applies in the same way, because it keeps its placeholder. The egress proxy allows
  the hosts of the MCP servers and the API keys of a newly selected set at once.
- An item deleted from a set is removed from the box at the next start. A built-in skill whose condition no longer
  holds is removed in the same way.
- When a set is deleted, the orchestrator removes it from the list of each box. A box keeps what is already installed,
  and gets the other sets of its list at the next start.

## Managing sets

Sets are managed in the dashboard. The "Agent sets" icon on the box list opens the set list; from there, one set
can be opened in its editor.

## Technical internals

The implementation is `orchestrator/src/agents.ts`, over the `agent_sets`, `agent_items`, `agent_repos`,
`agent_mcp_servers`, `agent_mcp_secrets` and `agent_api_keys` tables. The database is the source of truth; the files are derived from it.

### Repository checkouts

`orchestrator/src/skill-repos.ts` fetches a repository into `DATA_DIR/skill-repos/<repo id>/tree`. Each pull is a
shallow fetch into a new git directory, and the new files replace the old checkout in one step. The `agent_repos` row
keeps the commit, the skills found, and the error of the last pull.

This is the one place where the orchestrator runs git itself. A repository cannot make git run a program here: the new
git directory has no hooks, the configuration that names filters and helpers is never fetched, no system or user
configuration is read, and submodules are not fetched.

### Installation

`AgentStore.pack` packs the merged set as a tar stream, with one copy for each layout of the harness registry
(`orchestrator/src/harness.ts`). A box can have threads of each harness, and each agent reads only its own
directories:

| Content      | Claude                             | Codex                              | opencode                           |
| ------------ | ---------------------------------- | ---------------------------------- | ---------------------------------- |
| Instructions | `~/.claude/CLAUDE.md`              | `~/.codex/AGENTS.md`               | `~/.config/opencode/AGENTS.md`     |
| Skills       | `~/.claude/skills/<name>/SKILL.md` | `~/.agents/skills/<name>/SKILL.md` | `~/.agents/skills/<name>/SKILL.md` |

Codex and opencode read the same skill directory, so the tar holds each skill in it only once. opencode can also read
the instructions and skills of Claude Code. The orchestrator turns this off with `OPENCODE_DISABLE_CLAUDE_CODE`, so
opencode does not read the Claude Code copy of the set in addition to its own copy.

The file service (`files/src/agentset.ts`) unpacks the stream into a stage directory first, so a refused path changes
nothing.

### The reversible install

`~/.boxes/managed` lists what the last install put into the home: each instructions file, and each skill as a
directory. The next install removes these first. The file service accepts only paths inside the layouts. A stream or a
managed file cannot name `.ssh` or all of `.claude`.

### Deleting a set

The `box_agent_sets` table holds the list of each box, with the position of each set. Its rows reference the box and
the set with `ON DELETE CASCADE`. The items and the repositories of a set are deleted with the set, together with the
repository checkouts.

### MCP servers

`orchestrator/src/mcp-servers.ts` checks an MCP server at save and makes the `mcpServers` list for the
[ACP gateway](acp.md#mcp-servers). At each box start, the orchestrator copies the merged MCP servers into the
`mcp_servers` column of the box, so the list survives a restart of the orchestrator.

The `agent_mcp_secrets` table (`orchestrator/src/mcp-secrets.ts`) holds each secret with its full header value and its
placeholder. The placeholder stays the same while the secret exists, so a new token needs no new session.

`orchestrator/src/mcp-oauth.ts` is the OAuth client, based on `oauth4webapi`. It runs one refresh of a token at a time,
because a rotated refresh token works only once. The reconciler refreshes the tokens. The orchestrator also handles the
refused tokens that the [egress proxy](egress.md#interception) reports.

### API keys

`orchestrator/src/api-keys.ts` checks and stores the keys in the `agent_api_keys` table, with one row for each set and
variable name. A row holds the hosts, the key and the placeholder. The orchestrator stores the key unencrypted, because
it gives the key to the egress proxy. The API returns only the name, the hosts and the last four characters of the key.

The orchestrator sets the placeholders of the merged keys of a box in the environment of its container. The runtime
creates the container again at the next start when the environment changed. The egress policy holds each key with the
id `api-key:<owner>/<set>/<name>`.
