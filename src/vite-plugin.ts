import type { Plugin, ViteDevServer } from 'vite';
import { spawn, ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import MagicString from 'magic-string';
import { autoSetupSkills } from './auto-setup-skills';

const CHANNEL_PLUGIN_KEY = 'claude-annotator-plugin@claude-annotator-plugin';
const CHANNEL_PLUGIN_REPO = 'nguyenvanduocit/claude-annotator-plugin';

/**
 * Check whether the user has already enabled the channel plugin in their
 * Claude Code user-global settings. Returns false on any error so the
 * suggestion is printed (better noisy than silent + missing).
 */
function isChannelPluginEnabled(): boolean {
  try {
    const settingsPath = join(homedir(), '.claude', 'settings.json');
    if (!existsSync(settingsPath)) return false;
    const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
    return Boolean(settings?.enabledPlugins?.[CHANNEL_PLUGIN_KEY]);
  } catch {
    return false;
  }
}

function printChannelPluginSuggestion(): void {
  console.log(
    `[ai-annotator] 💡 Channel push plugin not detected. For instant push to Claude Code (instead of copy-paste), run once:\n` +
    `  /plugin marketplace add ${CHANNEL_PLUGIN_REPO}\n` +
    `  /plugin install ${CHANNEL_PLUGIN_KEY}\n` +
    `  claude --dangerously-load-development-channels plugin:${CHANNEL_PLUGIN_KEY}\n` +
    `  (Claude Code v2.1.80+; set autoSetupChannelPlugin: false in your vite.config to hide this.)`
  );
}

export interface AiAnnotatorOptions {
  /**
   * Port to run the server on
   * @default 7318
   */
  port?: number;
  /**
   * Address for the server to listen on
   * @default '127.0.0.1'
   */
  listenAddress?: string;
  /**
   * Public URL for reverse proxy scenarios
   * @default Automatically determined from listenAddress and port
   */
  publicAddress?: string;
  /**
   * Verbose logging
   * @default false
   */
  verbose?: boolean;
  /**
   * Inject source location data attributes into HTML elements
   * Enables precise line number detection for vanilla HTML/JS projects
   * @default true
   */
  injectSourceLoc?: boolean;
  /**
   * Automatically setup AI tool skill/instruction files with server address
   * Writes to: CLAUDE.md, .cursor/rules/, AGENTS.md, .github/copilot-instructions.md
   * @default true
   */
  autoSetupSkills?: boolean;
  /**
   * Print a one-time hint pointing the user at the Claude Code channel plugin
   * (claude-annotator-plugin) when it is not already enabled in their
   * ~/.claude/settings.json. The hint is the install commands themselves —
   * this plugin never modifies your global Claude Code config.
   * @default true
   */
  autoSetupChannelPlugin?: boolean;
}

// Data attribute name for source location
const SOURCE_LOC_ATTR = 'data-source-loc';

/**
 * Transform HTML to inject source location attributes
 * Uses regex-based parsing for performance (no external parser needed)
 */
function injectSourceLocations(code: string, id: string, root: string): { code: string; map: any } | null {
  // Only process HTML-like content
  if (!code.includes('<')) return null;

  const s = new MagicString(code);
  const relativePath = relative(root, id);
  let hasChanges = false;

  // Match opening HTML tags
  // Captures: full match, tag name, attributes
  const tagRegex = /<([a-zA-Z][a-zA-Z0-9-]*)((?:\s+(?:[^>"'\/=]+(?:=(?:"[^"]*"|'[^']*'|[^\s>"']+))?|\s))*)\s*\/?>/g;

  // Elements to skip (framework components, scripts, styles, void elements)
  const skipTags = new Set([
    'script', 'style', 'template', 'slot',
    'meta', 'link', 'base', 'br', 'hr', 'img', 'input', 'area', 'embed', 'source', 'track', 'wbr',
    'html', 'head', 'title', '!doctype',
    // Skip SVG internal elements (but not svg itself)
    'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'text', 'tspan', 'g', 'defs', 'use', 'symbol', 'clippath', 'mask', 'pattern', 'lineargradient', 'radialgradient', 'stop', 'filter',
  ]);

  let match;
  while ((match = tagRegex.exec(code)) !== null) {
    const [fullMatch, tagName, attributes] = match;
    const tagNameLower = tagName.toLowerCase();

    // Skip certain tags
    if (skipTags.has(tagNameLower)) continue;

    // Skip if already has source location
    if (attributes.includes(SOURCE_LOC_ATTR)) continue;

    // Skip framework components (PascalCase)
    if (tagName[0] === tagName[0].toUpperCase() && tagName[0] !== tagName[0].toLowerCase()) continue;

    // Calculate line and column
    const beforeMatch = code.slice(0, match.index);
    const lines = beforeMatch.split('\n');
    const line = lines.length;
    const column = lines[lines.length - 1].length + 1;

    // Insert the data attribute before the closing >
    const insertPos = match.index + fullMatch.length - (fullMatch.endsWith('/>') ? 2 : 1);
    const sourceLocAttr = ` ${SOURCE_LOC_ATTR}="${relativePath}:${line}:${column}"`;

    s.appendLeft(insertPos, sourceLocAttr);
    hasChanges = true;
  }

  if (!hasChanges) return null;

  return {
    code: s.toString(),
    map: s.generateMap({ hires: true }),
  };
}

class AiAnnotatorServer {
  private serverProcess: ChildProcess | null = null;
  private options: Required<AiAnnotatorOptions>;
  private packageDir: string;
  private isRunningFromSource: boolean;
  private projectRoot: string;

  constructor(options: AiAnnotatorOptions = {}, projectRoot: string = process.cwd()) {
    this.projectRoot = projectRoot;
    const port = options.port ?? 7318;
    const listenAddress = options.listenAddress ?? '127.0.0.1';

    this.options = {
      port,
      listenAddress,
      publicAddress: options.publicAddress ?? `http://${listenAddress}:${port}`,
      verbose: options.verbose ?? false,
      injectSourceLoc: options.injectSourceLoc ?? true,
      autoSetupSkills: options.autoSetupSkills ?? true,
      autoSetupChannelPlugin: options.autoSetupChannelPlugin ?? true,
    };

    // Detect if we're running from source (src/) or from installed package (dist/)
    const currentFileDir = dirname(fileURLToPath(import.meta.url));
    this.isRunningFromSource = currentFileDir.endsWith('/src') || currentFileDir.endsWith('\\src');
    this.packageDir = dirname(currentFileDir);

    this.log(`Package directory: ${this.packageDir}`);
    this.log(`Running from ${this.isRunningFromSource ? 'source' : 'installed package'}`);
  }

  async start(): Promise<void> {
    if (this.serverProcess) {
      return;
    }

    // Check if server is already running on the port
    const isRunning = await this.isServerRunning();
    if (isRunning) {
      this.log(`Server already running on port ${this.options.port}, skipping spawn`);
      return;
    }

    // Determine the server file to run
    let serverFile: string;
    let cmd: string;
    let args: string[];

    if (this.isRunningFromSource) {
      // Running from source: run TypeScript file directly with bun
      serverFile = join(this.packageDir, 'src', 'index.ts');
      cmd = 'bun';
      args = [serverFile];
    } else {
      // Production: run compiled JavaScript file
      serverFile = join(this.packageDir, 'dist', 'index.cjs');

      // Check if dist/index.cjs exists, if not try to use bun with src/index.ts as fallback
      if (!existsSync(serverFile)) {
        const fallbackFile = join(this.packageDir, 'src', 'index.ts');
        if (existsSync(fallbackFile)) {
          this.log('dist/index.cjs not found, falling back to src/index.ts');
          serverFile = fallbackFile;
          cmd = 'bun';
          args = [serverFile];
        } else {
          throw new Error(`Annotator server file not found at ${serverFile} or ${fallbackFile}`);
        }
      } else {
        // Use node for compiled CJS in production
        cmd = 'node';
        args = [serverFile];
      }
    }

    // Add CLI arguments
    args.push('--port', String(this.options.port));
    args.push('--listen', this.options.listenAddress);
    args.push('--public-address', this.options.publicAddress);
    if (this.options.verbose) {
      args.push('--verbose');
    }
    this.log(`Starting annotator server: ${cmd} ${args.join(' ')}`);
    this.log(`Working directory: ${this.packageDir}`);

    // Start the server process
    this.serverProcess = spawn(cmd, args, {
      cwd: this.packageDir,
      env: { ...process.env, AI_ANNOTATOR_PROJECT_ROOT: this.projectRoot },
      stdio: this.options.verbose ? 'inherit' : 'pipe',
    });

    if (!this.options.verbose && this.serverProcess.stderr) {
      this.serverProcess.stderr.on('data', (data) => {
        console.error(`[ai-annotator-server] Error: ${data}`);
      });
    }

    this.serverProcess.on('error', (error) => {
      console.error('[ai-annotator-server] Failed to start:', error);
    });

    this.serverProcess.on('exit', (code) => {
      if (code !== 0 && code !== null) {
        console.error(`[ai-annotator-server] Process exited with code ${code}`);
      }
      this.serverProcess = null;
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
      if (await this.isServerRunning()) return;
    }
    this.log('Server did not respond to health check within 5 seconds');
  }

  async stop(): Promise<void> {
    if (this.serverProcess) {
      this.log('Stopping annotator server...');

      // Send SIGTERM for graceful shutdown
      this.serverProcess.kill('SIGTERM');

      // Wait for process to exit
      await new Promise<void>((resolve) => {
        if (!this.serverProcess) {
          resolve();
          return;
        }

        const timeout = setTimeout(() => {
          // Force kill if not exited after 5 seconds
          if (this.serverProcess) {
            this.log('Force killing annotator server...');
            this.serverProcess.kill('SIGKILL');
          }
          resolve();
        }, 5000);

        this.serverProcess.on('exit', () => {
          clearTimeout(timeout);
          resolve();
        });
      });

      this.serverProcess = null;
    }
  }


  private async isServerRunning(): Promise<boolean> {
    try {
      const response = await fetch(`http://${this.options.listenAddress}:${this.options.port}/health`, {
        signal: AbortSignal.timeout(1000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  private log(message: string): void {
    if (this.options.verbose) {
      console.log(`[ai-annotator] ${message}`);
    }
  }

  getInjectScript(): string {
    return `<script src="${this.options.publicAddress}/annotator-toolbar.js" type="module" async></script>`;
  }
}

function injectScriptIntoHtml(html: string, scriptTag: string): string {
  if (html.includes('</body>')) {
    return html.replace('</body>', `${scriptTag}\n</body>`);
  } else if (html.includes('</html>')) {
    return html.replace('</html>', `${scriptTag}\n</html>`);
  }
  return html + scriptTag;
}

/**
 * AI-powered element annotator for Vite development.
 *
 * PRODUCTION SAFETY: Uses `apply: 'serve'` - completely inactive during
 * production builds (`vite build`). No scripts injected, no server started.
 */
export function aiAnnotator(options: AiAnnotatorOptions = {}): Plugin {
  let serverManager: AiAnnotatorServer;
  let root = process.cwd();
  const injectSourceLoc = options.injectSourceLoc ?? true;

  return {
    name: 'vite-plugin-ai-annotator',
    // Only apply plugin during development (serve command)
    apply: 'serve',

    configResolved(config) {
      root = config.root;
      serverManager = new AiAnnotatorServer(options, root);

      // Auto-setup AI tool skill/instruction files
      if (options.autoSetupSkills !== false) {
        const serverUrl = options.publicAddress ?? `http://${options.listenAddress ?? '127.0.0.1'}:${options.port ?? 7318}`;
        const skillsResult = autoSetupSkills({
          projectRoot: root,
          serverUrl,
          verbose: options.verbose,
        });

        if (skillsResult.updated.length > 0) {
          console.log(`[ai-annotator] ✅ AI skills updated: ${skillsResult.updated.map(f => f.replace(root + '/', '')).join(', ')}`);
        }
      }

      // Hint about the channel plugin if it isn't already enabled. We only
      // read ~/.claude/settings.json — never write to it.
      if (options.autoSetupChannelPlugin !== false && !isChannelPluginEnabled()) {
        printChannelPluginSuggestion();
      }
    },

    async buildStart() {
      await serverManager.start();
    },

    // Transform HTML files to inject source location attributes
    transform(code, id) {
      if (!injectSourceLoc) return null;

      // Only process HTML files
      if (!id.endsWith('.html')) return null;

      // Skip node_modules
      if (id.includes('node_modules')) return null;

      return injectSourceLocations(code, id, root);
    },

    // For regular Vite apps (SPA)
    transformIndexHtml(html: string, ctx) {
      if (!serverManager) {
        return html;
      }

      let result = html;

      // Inject source location attributes
      if (injectSourceLoc && ctx.filename) {
        const transformed = injectSourceLocations(html, ctx.filename, root);
        if (transformed) {
          result = transformed.code;
        }
      }

      // Inject toolbar script
      return injectScriptIntoHtml(result, serverManager.getInjectScript());
    },

    // For SSR frameworks like Nuxt - intercept HTML responses
    configureServer(server: ViteDevServer) {
      server.httpServer?.on('close', () => {
        serverManager.stop();
      });

      server.middlewares.use((_req, res, next) => {
        if (!serverManager) {
          return next();
        }

        // Only an HTML page whose headers are still open is held to inject the toolbar; every
        // other response (an API stream, server-sent events, assets) passes through as written,
        // so a streamed reply reaches the browser line by line.
        const originalWrite = res.write.bind(res);
        const originalEnd = res.end.bind(res);
        const chunks: Buffer[] = [];
        let holding: boolean | undefined;

        const holds = () => {
          if (holding === undefined) {
            const contentType = res.getHeader('content-type');
            holding =
              !res.headersSent && typeof contentType === 'string' && contentType.includes('text/html');
            if (!holding) {
              res.write = originalWrite;
              res.end = originalEnd;
            }
          }
          return holding;
        };

        res.write = function(chunk: any, ...args: any[]) {
          if (!holds()) return originalWrite(chunk, ...args);
          if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          return true;
        } as any;

        res.end = function(chunk?: any, ...args: any[]) {
          if (!holds()) return originalEnd(chunk, ...args);
          if (chunk && typeof chunk !== 'function') {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          const callback = args.filter((arg) => typeof arg === 'function');
          if (chunks.length === 0) return originalEnd(undefined, ...callback);
          const html = Buffer.concat(chunks).toString('utf-8');
          const injectedHtml = injectScriptIntoHtml(html, serverManager.getInjectScript());
          res.setHeader('content-length', Buffer.byteLength(injectedHtml));
          return originalEnd(injectedHtml, ...callback);
        } as any;

        next();
      });
    },

    async closeBundle() {
      await serverManager.stop();
    },
  };
}

// Default export for convenience
export default aiAnnotator;