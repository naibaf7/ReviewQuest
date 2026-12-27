import * as os from 'node:os';
import * as vscode from 'vscode';
import { AGENT_LABEL, BACKENDS } from '../core/agents/backends';
import { cleanUrl } from '../core/agents/openai';
import { findProgram, isFile } from '../core/find';
import { INSTALL_PAGE, installCommand, loginArgs, loginEnv, type Tool } from '../core/install';
import type { Agents } from './context';
import { place } from './place';

const LABEL: Record<Tool, string> = { git: 'Git', gh: 'GitHub CLI', claude: 'Claude Code CLI', codex: 'Codex CLI', copilot: 'GitHub Copilot CLI', antigravity: 'Antigravity CLI', grok: 'Grok Build CLI', cursor: 'Cursor CLI', openai: AGENT_LABEL.openai };
const AGENT = 'Agent that explains the change. One agent is enough';
const the = (tool: Tool) => (tool === 'git' ? LABEL.git : `the ${LABEL[tool]}`);
const PURPOSE: Record<Tool, string> = {
  git: 'Needed for every review',
  claude: AGENT,
  codex: AGENT,
  copilot: `${AGENT}. The Copilot in VS Code does not include it`,
  antigravity: `${AGENT}. The Antigravity app does not include it`,
  grok: `${AGENT}. The Grok Build editor does not include it`,
  cursor: `${AGENT}. For Cursor accounts without access to Grok Build`,
  openai: 'Instead of an agent CLI: any server with an OpenAI-compatible API, also on your own computer',
  gh: 'Optional. Signs you in to GitHub where the editor cannot',
};
const TOOLS: Tool[] = ['git', ...BACKENDS, 'gh'];
const CHECK_MS = 3000;

/** Helps to install and log in to the programs ReviewQuest runs. Commands are filled in; the user starts them. */
export class Setup implements vscode.Disposable {
  private readonly open = new Map<Tool, { terminal: vscode.Terminal; timer: NodeJS.Timeout }>();
  private readonly logins = new Map<vscode.Terminal, Tool>();
  private readonly closed = vscode.window.onDidCloseTerminal((t) => {
    const login = this.logins.get(t);
    if (login) this.onChanged(login);
    this.logins.delete(t);
    for (const [tool, o] of this.open) if (o.terminal === t) this.done(tool, !!this.find(tool));
  });

  constructor(
    private readonly agents: Agents,
    /** Called after a tool was installed, and after an attempt to log in. */
    private readonly onChanged: (tool: Tool) => void,
  ) {}

  dispose() {
    this.closed.dispose();
    for (const o of this.open.values()) clearInterval(o.timer);
  }

  find(tool: Tool): string | undefined {
    return tool === 'git' || tool === 'gh' ? findProgram(tool) : this.agents.find(tool);
  }

  async install(tool: Tool): Promise<void> {
    if (tool === 'openai') return this.endpoint(); // a server, not a program
    const running = this.open.get(tool);
    if (running) return running.terminal.show();
    const command = installCommand(tool, {
      platform: process.platform,
      root: process.getuid?.() === 0,
      has: (p) => !!findProgram(p),
    });
    if (!command) {
      const page = 'Open instructions';
      if ((await vscode.window.showInformationMessage(`There is no ready-made command to install ${the(tool)} ${place()}.`, page)) === page) await vscode.env.openExternal(vscode.Uri.parse(INSTALL_PAGE[tool]));
      return;
    }
    const terminal = vscode.window.createTerminal({
      name: `Install ${LABEL[tool]}`,
      cwd: os.homedir(), // not the repository, whose files could influence the command
      shellPath: process.platform === 'win32' ? 'powershell.exe' : process.platform === 'linux' ? ['/bin/bash', '/bin/sh'].find(isFile) : undefined,
      message: `Press Enter to install ${the(tool)} ${place()}. ReviewQuest notices when it is done.\r\nInstructions: ${INSTALL_PAGE[tool]}\r\n`,
    });
    terminal.show();
    terminal.sendText(command, false);
    let seen = false;
    const timer = setInterval(() => {
      const found = !!this.find(tool);
      if (found && seen) this.done(tool, true); // twice, to let the installer finish
      seen = found;
    }, CHECK_MS);
    this.open.set(tool, { terminal, timer });
  }
  private done(tool: Tool, installed: boolean) {
    clearInterval(this.open.get(tool)?.timer);
    this.open.delete(tool);
    if (!installed) return;
    this.onChanged(tool);
    if (tool === 'git') return void vscode.window.showInformationMessage('Git is installed.');
    const login = 'Log in';
    void vscode.window.showInformationMessage(`The ${LABEL[tool]} is installed.`, login).then((answer) => answer === login && this.login(tool));
  }

  login(tool: Exclude<Tool, 'git'>): unknown {
    if (tool === 'openai') return this.agents.find(tool) ? this.key() : this.endpoint();
    const bin = this.find(tool);
    if (!bin) return this.install(tool);
    const remote = !!vscode.env.remoteName;
    const terminal = vscode.window.createTerminal({ name: `${LABEL[tool]} login`, cwd: os.homedir(), shellPath: bin, shellArgs: loginArgs(tool, remote), env: loginEnv(tool, remote) });
    this.logins.set(terminal, tool);
    terminal.show();
  }

  /** Ask where the endpoint is, then for its key. */
  private async endpoint(): Promise<void> {
    const text = await vscode.window.showInputBox({
      title: 'Address of the endpoint',
      prompt: 'Usually ends in /v1. The code under review is sent there.',
      placeHolder: 'https://api.openai.com/v1, or http://localhost:11434/v1 for Ollama',
      value: this.agents.endpoint,
      ignoreFocusOut: true,
      validateInput: (v) => (!v.trim() || cleanUrl(v) ? undefined : 'Enter an address that starts with https:// or http://'),
    });
    const url = text && cleanUrl(text);
    if (!url) return;
    await this.agents.setEndpoint(url);
    await this.key();
  }
  private async key(): Promise<void> {
    const url = this.agents.endpoint;
    if (!url) return;
    const has = !!(await this.agents.endpointKey(url));
    const { host, protocol } = new URL(url);
    const key = await vscode.window.showInputBox({
      title: `API key for ${host}`,
      prompt: `${has ? 'Leave empty to keep the current key.' : 'Leave empty if the server needs none.'} It is kept in the editor's secret storage and only sent to ${host}.${protocol === 'http:' && !/^(localhost|127\.|\[::1\])/.test(host) ? ' This connection is not encrypted.' : ''}`,
      password: true,
      ignoreFocusOut: true,
    });
    if (key?.trim()) await this.agents.setEndpointKey(url, key.trim());
    this.onChanged('openai');
  }

  /** Everything ReviewQuest can use, with what is there and what is missing. */
  async pick(): Promise<void> {
    const items = TOOLS.map((tool) => {
      const bin = this.find(tool);
      if (tool === 'openai') return { tool, bin: undefined, label: `$(${bin ? 'check' : 'plug'}) ${LABEL[tool]}`, description: bin ? `Change address or key · ${bin}` : 'Set up', detail: PURPOSE[tool] };
      return { tool, bin, label: `$(${bin ? 'check' : 'cloud-download'}) ${LABEL[tool]}`, description: bin ? (tool === 'git' ? bin : `Log in · ${bin}`) : 'Install', detail: PURPOSE[tool] };
    });
    const chosen = await vscode.window.showQuickPick(items, { title: `Tools ${place()}`, placeHolder: 'Choose what to install or log in to' });
    if (!chosen) return;
    if (!chosen.bin) return this.install(chosen.tool);
    if (chosen.tool !== 'git') this.login(chosen.tool);
  }
}
