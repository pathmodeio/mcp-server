#!/usr/bin/env node

/**
 * Pathmode CLI
 * The Intent Engineering platform for product teams building with AI
 *
 * Commands:
 *   preflight [path]    Run the deterministic readiness gate on an intent.md or an OpenSpec
 *                       change. Free, local, no account, exits non-zero when the gate blocks.
 *   validate [file]     Validate an intent.md file against the IntentSpec schema
 *   login               Configure API key for Pathmode cloud access
 *   init                Initialize a project with intent files (CLAUDE.md, .cursorrules, intent.md)
 *   pull                Pull latest intent data from Pathmode
 *   push                Push status updates back to Pathmode
 *   status              Show workspace intents and their current status
 */

import { Command } from 'commander';
import chalk from 'chalk';
import fs from 'fs';
import path from 'path';
import Ajv from 'ajv';
import { PathmodeClient, loadConfig, type PathmodeConfig } from './api-client';
import { verifyAndSaveLogin } from './login';
import { resolveAnchorErrors } from '../../intentspec-format/anchors';
import { unknownFieldWarnings } from '../../intentspec-format/unknownFields';
import { hasFrontmatter, NO_FRONTMATTER, readDocument } from '../../intentspec-format/readDocument';

const program = new Command();

// Detect the GitHub ACTION invocation specifically: action.yml runs dist/index.js with no
// argv and passes INPUT_FILE through the environment. The old check keyed on GITHUB_ACTIONS
// alone, which is set for EVERY step of every workflow, so `pathmode preflight <path>` inside
// any CI job silently ran the legacy frontmatter validation against intent.md instead — and
// could exit 0 while the named path was never read. An explicit command always wins.
const isGitHubAction = (!!process.env.GITHUB_ACTIONS || !!process.env.INPUT_FILE)
    && process.argv.slice(2).length === 0;

program
    .name('pathmode')
    .description('Pathmode CLI — Intent Engineering for AI product teams')
    // Read from package.json rather than a literal: the two drifted once already (package.json
    // said 2.1.2 while `--version` still answered 2.1.1), and a CLI that misreports its own
    // version makes every "which build are you on?" bug report unanswerable. ncc inlines the
    // JSON at build time, so this stays a single self-contained bundle.
    .version(require('../package.json').version as string);

// ============================================================
// validate — Existing command (preserved)
// ============================================================

const validateIntent = async (file: string) => {
    const filePath = path.resolve(process.cwd(), file);
    if (!fs.existsSync(filePath)) {
        console.error(chalk.red(`Error: File not found: ${filePath}`));
        process.exit(1);
    }

    try {
        const content = fs.readFileSync(filePath, 'utf-8');
        // Validation applies to the normalized model, not the file, as in the GitHub Action.
        const normalized = readDocument(content);
        if (!normalized.ok) {
            console.error(chalk.red(`\u274C Invalid IntentSpec: ${file}`));
            console.error(chalk.yellow(`- ${normalized.error}${normalized.line ? ` (line ${normalized.line})` : ''}`));
            process.exit(1);
        }
        const data = normalized.doc;

        const schema = JSON.parse(fs.readFileSync(path.join(__dirname, 'schema.json'), 'utf-8'));
        const ajv = new Ajv({ allErrors: true });
        const validate = ajv.compile(schema);
        const valid = validate(data);

        // Warnings only: they never change the verdict or the exit code.
        for (const warning of [...unknownFieldWarnings(data), ...normalized.warnings]) {
            console.warn(chalk.yellow(`\u26A0 ${warning}`));
        }

        const anchorErrors = valid ? resolveAnchorErrors(data) : [];
        if (valid && anchorErrors.length === 0) {
            console.log(chalk.green(`\u2705 ${file} is a valid IntentSpec!`));
            process.exit(0);
        } else {
            console.error(chalk.red(`\u274C Invalid IntentSpec: ${file}`));
            validate.errors?.forEach(err => {
                const errorPath = (err as any).instancePath || (err as any).dataPath || 'Root';
                console.error(chalk.yellow(`- ${errorPath} ${err.message}`));
            });
            anchorErrors.forEach(error => console.error(chalk.yellow(`- ${error}`)));
            if (!valid && !hasFrontmatter(content)) console.error(chalk.yellow(`- ${NO_FRONTMATTER}`));
            process.exit(1);
        }
    } catch (error) {
        console.error(chalk.red(`An error occurred: ${(error as Error).message}`));
        process.exit(1);
    }
};

program
    .command('validate')
    .description('Validate an intent.md file against the IntentSpec schema')
    .argument('[file]', 'Path to the intent file', 'intent.md')
    .action(validateIntent);

// ============================================================
// login — Configure API access
// ============================================================

// ============================================================
// preflight — the deterministic gate, free and local
// ============================================================

/**
 * Reaches across the package boundary on purpose, the same way
 * packages/mcp-server/src/round-trip.test.ts reaches into the app: a second copy of the readiness
 * gate or the OpenSpec reader would drift, and drift in exactly this projection is what the corpus
 * audit was run to catch (docs/research/openspec-corpus-audit.md). ncc inlines both into dist, so
 * the published CLI stays self-contained.
 */
import { computeReadinessVerdict, formatReadinessVerdict } from '../../mcp-server/src/readiness';
// parseFrontmatter, not gray-matter directly: `---js` front matter is executable and these
// commands run against repositories the user does not control. See local-reader.ts.
import { parseIntentMarkdown, parseFrontmatter } from '../../mcp-server/src/local-reader';
import { listRelative, locateIntentFile, otherMarkdownHint } from '../../mcp-server/src/intent-file-location';
import { describePlan, planIntentFile, writeIntentFile, type IntentFilePlan } from './intent-file';
import { replaceWithBackup, writeRoot } from '../../mcp-server/src/replace-with-backup';
import { mergePathmodeSection } from '../../mcp-server/src/pathmode-section';
import { detectOpenSpec } from '../../../scripts/openspec-corpus/openspec-reader';
import { readOpenSpecChangeForPathmode, isProductReadError } from '../../mcp-server/src/openspec-product-reader';

type PreflightSubject = { spec: unknown; source: string; kind: 'intent.md' | 'openspec'; notes?: string[] };

/**
 * parseIntentMarkdown throws on front matter it refuses to parse — executable `---js`, or a
 * language with no registered engine. preflight runs on repositories the user does not control,
 * so that is a reachable path, not a corner case: send it down the error channel
 * resolvePreflightSubject already has (clean message, exit 2) instead of surfacing a raw
 * stack trace.
 */
function readIntentSubject(abs: string): PreflightSubject | { error: string } {
    try {
        return { spec: parseIntentMarkdown(fs.readFileSync(abs, 'utf-8')), source: abs, kind: 'intent.md' };
    } catch (e) {
        return { error: `${abs}: ${e instanceof Error ? e.message : String(e)}` };
    }
}

/**
 * Resolve what to grade, in the order a person would expect: an explicit path wins, then a local
 * intent.md (at the root, else the single one in an intent/ folder, as the MCP server resolves it),
 * then the OpenSpec change this repo is already working on. The last one is the point: a repo
 * that has never heard of Pathmode still has something worth grading.
 */
function resolvePreflightSubject(target?: string): PreflightSubject | { error: string } {
    if (target) {
        const abs = path.resolve(process.cwd(), target);
        if (!fs.existsSync(abs)) return { error: `Nothing at ${abs}` };
        if (fs.statSync(abs).isDirectory()) {
            const read = readOpenSpecChangeForPathmode({ id: path.basename(abs), dir: abs });
            if (isProductReadError(read)) return { error: read.error };
            return { spec: read.spec, source: abs, kind: 'openspec', notes: read.notes };
        }
        return readIntentSubject(abs);
    }

    const cwd = process.cwd();
    const located = locateIntentFile(cwd);
    if (located.kind === 'found') return readIntentSubject(located.path);
    if (located.kind === 'ambiguous') {
        const first = listRelative(cwd, [located.paths[0]]);
        return {
            error: `This repo keeps ${located.paths.length} intent files in intent/: ${listRelative(cwd, located.paths)}. Pass the one to preflight, e.g. pathmode preflight ${first}`,
        };
    }

    const ctx = detectOpenSpec(process.cwd());
    if (ctx && ctx.changes.length === 1) {
        const change = ctx.changes[0];
        const read = readOpenSpecChangeForPathmode(change);
        if (isProductReadError(read)) return { error: read.error };
        return { spec: read.spec, source: change.dir, kind: 'openspec', notes: read.notes };
    }
    if (ctx && ctx.changes.length > 1) {
        // Same rule the MCP resolver documents: never guess between changes. Directory order is
        // not "the active change", and grading the wrong one exits 0/1 about work the user did
        // not ask about.
        return {
            error: `This repo has ${ctx.changes.length} OpenSpec changes: ${ctx.changes.map(c => c.id).join(', ')}. Pass the one to preflight, e.g. pathmode preflight openspec/changes/${ctx.changes[0].id}`,
        };
    }

    const hint = otherMarkdownHint(cwd, located.otherMarkdown,
        `Pass the one to preflight, e.g. pathmode preflight ${listRelative(cwd, located.otherMarkdown.slice(0, 1))}`);
    return { error: `No intent.md here or in intent/, and no OpenSpec change directory found.${hint || ' Pass a path, or run this where one of those lives.'}` };
}

const preflight = async (target: string | undefined) => {
    const resolved = resolvePreflightSubject(target);
    if ('error' in resolved) {
        console.error(chalk.red(`✗ ${resolved.error}`));
        process.exit(2);
    }

    const { spec, source, kind, notes } = resolved;
    const verdict = computeReadinessVerdict(spec as never);
    // A relative path that climbs out of cwd is noise; show the real one.
    const relCandidate = path.relative(process.cwd(), source);
    const rel = !relCandidate || relCandidate.startsWith('..') ? source : relCandidate;

    console.log();
    console.log(chalk.dim(`Read ${kind === 'openspec' ? 'OpenSpec change' : 'intent.md'} at ${rel}`));
    // Which document the verdict is actually about. Without this, a change carrying both an
    // intent.md and a proposal.md gives no clue which one was graded.
    for (const note of notes ?? []) console.log(chalk.dim(`  ${note}`));
    console.log();

    // Show what was extracted per dimension BEFORE the verdict, so a wrong verdict is visibly
    // traceable to a wrong read rather than looking like a judgment about the author.
    for (const key of ['goal', 'objective', 'outcomes', 'constraints', 'edgeCases', 'verification'] as const) {
        const d = verdict.detail[key];
        const mark = d.state === 'pass' ? chalk.green('✓')
            : d.state === 'not_applicable' ? chalk.dim('–')
                : d.state === 'unconfirmed' ? chalk.yellow('?') : chalk.dim('·');
        const note = d.state === 'unconfirmed' && d.extracted
            ? chalk.dim(`  read: "${d.extracted.replace(/\s+/g, ' ').slice(0, 68)}${d.extracted.length > 68 ? '…' : ''}"`)
            : d.state === 'absent' ? chalk.dim('  nothing found') : '';
        console.log(`  ${mark} ${key}${note}`);
    }

    console.log();
    console.log(formatReadinessVerdict(verdict, undefined,
        kind === 'openspec'
            ? 'Nothing was written. This is a read-only view of what a product-intent gate makes of this change.'
            : 'Repair the failing fields and re-run. The verdict is deterministic: the same spec always gets the same result.'));

    if (kind === 'openspec') {
        console.log();
        console.log(chalk.dim('This graded an OpenSpec change with Pathmode\'s product-intent gate. It reads your'));
        console.log(chalk.dim('files and changes nothing. A "?" means the check read your text and could not confirm'));
        console.log(chalk.dim('it, which is often the check\'s vocabulary rather than your writing.'));
    }

    // Non-zero on a failing gate so this is usable as a CI step; @pathmode/cli is also the
    // GitHub Action bundle, so preflight-in-CI arrives with no extra work.
    // Exit on the RESOLVED verdict: a confirmed or waived dimension must not keep CI red, or
    // the confirmation loop is invisible to the one consumer that acts on the exit code. An
    // unresolved product choice keeps it red even at 6/6: the web app and the MCP server refuse
    // to hand such a spec to an agent, and CI must agree with them.
    process.exit(verdict.executionReady ? 0 : 1);
};

program
    .command('preflight')
    .description('Run the deterministic readiness gate on an intent.md or an OpenSpec change. Free, local, no account.')
    .argument('[path]', 'intent.md file or OpenSpec change directory. Defaults to ./intent.md, then the active OpenSpec change.')
    .action(preflight);

program
    .command('login')
    .description('Configure API key for Pathmode cloud access')
    .option('--key <key>', 'API key (starts with pm_live_)')
    .option('--url <url>', 'Pathmode API URL', 'https://pathmode.io')
    .option('--workspace <id>', 'Workspace ID')
    .action(async (options) => {
        console.log(chalk.cyan('\n\ud83d\udd11 Pathmode CLI Login\n'));

        let apiKey = options.key;
        let apiUrl = options.url;
        let workspaceId = options.workspace;

        // If no key provided, prompt for interactive setup
        if (!apiKey) {
            console.log(chalk.gray('To get an API key:'));
            console.log(chalk.gray('1. Go to your Pathmode workspace settings'));
            console.log(chalk.gray('2. Navigate to "API Keys"'));
            console.log(chalk.gray('3. Create a new key and paste it here\n'));

            // Read from stdin
            const readline = await import('readline');
            const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

            apiKey = await new Promise<string>((resolve) => {
                rl.question(chalk.white('API Key: '), (answer) => {
                    resolve(answer.trim());
                });
            });

            if (!workspaceId) {
                workspaceId = await new Promise<string>((resolve) => {
                    rl.question(chalk.white('Workspace ID: '), (answer) => {
                        resolve(answer.trim());
                    });
                });
            }

            rl.close();
        }

        if (!apiKey?.startsWith('pm_live_')) {
            console.error(chalk.red('Invalid API key. Keys must start with pm_live_'));
            process.exit(1);
        }

        if (!(await verifyAndSaveLogin({ apiKey, apiUrl, workspaceId }))) {
            process.exit(1);
        }
    });

// ============================================================
// init — Initialize project with intent files
// ============================================================

program
    .command('init')
    .description('Initialize project with Pathmode intent files (CLAUDE.md section, .cursorrules, intent.md)')
    .option('--intent <id>', 'Specific intent ID to use')
    .option('--discard-local', 'Replace intent.md with the workspace version even if text only it holds is lost')
    .option('--dry-run', 'Show what would be written without creating files')
    .action(async (options) => {
        console.log(chalk.cyan('\n\ud83d\ude80 Pathmode Init\n'));

        const config = loadConfig();
        if (!config) {
            console.error(chalk.red('Not logged in. Run `pathmode login` first.'));
            process.exit(1);
        }

        const client = new PathmodeClient(config);

        try {
            // Fetch data
            console.log(chalk.gray('Fetching workspace data...'));
            const [claudeMd, cursorRules, intentMd] = await Promise.all([
                client.exportClaudeMd(),
                client.exportCursorRules(options.intent),
                client.exportIntentMd(options.intent),
            ]);

            const cwd = process.cwd();
            const intentPath = path.join(cwd, 'intent.md');
            const plan = await planIntentFile({
                file: intentPath, exported: intentMd, discardLocal: options.discardLocal, exportIntent: id => client.exportIntentMd(id),
            });

            if (options.dryRun) {
                console.log(chalk.yellow('\n--- DRY RUN ---\n'));
                console.log(chalk.white('Would write CLAUDE.md section:'));
                console.log(chalk.gray(claudeMd.substring(0, 200) + '...\n'));
                console.log(chalk.white('Would write .cursorrules:'));
                console.log(chalk.gray(cursorRules.substring(0, 200) + '...\n'));
                if (plan.kind === 'refused') {
                    console.log(chalk.yellow('Would stop without writing any file:'));
                    printPlan(plan);
                    process.exit(1);
                }
                console.log(chalk.white(plan.kind === 'unchanged' ? 'intent.md is already up to date.' : 'Would write intent.md:'));
                if (plan.kind !== 'unchanged') console.log(chalk.gray(plan.content.substring(0, 200) + '...\n'));
                printPlan(plan);
                return;
            }

            applyIntentPlan(intentPath, plan, writeRoot(cwd));

            const rest = eachFile();
            await rest.write('.cursorrules', 'Written', () => writeCursorRules(path.join(cwd, '.cursorrules'), cursorRules));
            await rest.write('CLAUDE.md', 'Written', () => writePathmodeSection(path.join(cwd, 'CLAUDE.md'), claudeMd));
            rest.finish();

            console.log(chalk.cyan('\n\u2728 Project initialized with Pathmode intent context!'));
            console.log(chalk.gray('Run `pathmode pull` to update these files later.'));
        } catch (e: any) {
            console.error(chalk.red(`Failed: ${e.message}`));
            process.exit(1);
        }
    });

// ============================================================
// pull — Pull latest data from Pathmode
// ============================================================

program
    .command('pull')
    .description('Pull latest intent data from Pathmode and update local files')
    .option('--intent <id>', 'Specific intent ID to pull')
    .option('--only <files>', 'Only update specific files (claude-md,agents-md,cursorrules,intent-md)', '')
    .option('--discard-local', 'Replace intent.md with the workspace version even if text only it holds is lost')
    .action(async (options) => {
        console.log(chalk.cyan('\n\u2b07\ufe0f  Pathmode Pull\n'));

        const config = loadConfig();
        if (!config) {
            console.error(chalk.red('Not logged in. Run `pathmode login` first.'));
            process.exit(1);
        }

        const client = new PathmodeClient(config);
        const cwd = process.cwd();
        const onlyFiles = options.only ? options.only.split(',').map((f: string) => f.trim()) : [];

        try {
            const shouldUpdate = (file: string) => onlyFiles.length === 0 || onlyFiles.includes(file);

            // First, so a pull that must not touch intent.md does not leave the other files describing
            // a different intent. An export the workspace refuses is reported in its turn
            // below, after the files that can still be updated, as before.
            const intentPath = path.join(cwd, 'intent.md');
            let plan: IntentFilePlan | undefined;
            let exportError: unknown;
            if (shouldUpdate('intent-md')) {
                console.log(chalk.gray('Pulling intent.md...'));
                try {
                    const exported = await client.exportIntentMd(options.intent);
                    plan = await planIntentFile({
                        file: intentPath, exported, discardLocal: options.discardLocal, exportIntent: id => client.exportIntentMd(id),
                    });
                } catch (e) {
                    exportError = e;
                }
                // Written before the other files too: if it fails, none of them has changed.
                if (plan) applyIntentPlan(intentPath, plan, writeRoot(cwd));
            }

            const rest = eachFile();
            if (shouldUpdate('claude-md')) {
                console.log(chalk.gray('Pulling CLAUDE.md content...'));
                await rest.write('CLAUDE.md', 'Updated', async () => writePathmodeSection(path.join(cwd, 'CLAUDE.md'), await client.exportClaudeMd()));
            }

            // AGENTS.md is opt-in (Codex / Grok Build). It carries the same
            // agent-agnostic context as CLAUDE.md, so syncing it by default would
            // just duplicate CLAUDE.md \u2014 only write it when explicitly requested
            // via --only agents-md.
            if (onlyFiles.includes('agents-md')) {
                console.log(chalk.gray('Pulling AGENTS.md content...'));
                await rest.write('AGENTS.md', 'Updated', async () => writePathmodeSection(path.join(cwd, 'AGENTS.md'), await client.exportAgentsMd()));
            }

            if (shouldUpdate('cursorrules')) {
                console.log(chalk.gray('Pulling .cursorrules...'));
                await rest.write('.cursorrules', 'Updated', async () => writeCursorRules(path.join(cwd, '.cursorrules'), await client.exportCursorRules(options.intent)));
            }

            if (exportError) rest.failed('intent.md', exportError);
            rest.finish();

            console.log(chalk.cyan('\n\u2728 Local files synced with Pathmode!'));
        } catch (e: any) {
            console.error(chalk.red(`Failed: ${e.message}`));
            process.exit(1);
        }
    });

// ============================================================
// push — Push updates back to Pathmode
// ============================================================

program
    .command('push')
    .description('Push status updates or notes back to Pathmode')
    .option('--shipped', 'Mark the current intent as shipped')
    .option('--verified', 'Mark the current intent as verified')
    .option('--note <text>', 'Log an implementation note')
    .option('--intent <id>', 'Specific intent ID (defaults to intent.md)')
    .action(async (options) => {
        console.log(chalk.cyan('\n\u2b06\ufe0f  Pathmode Push\n'));

        const config = loadConfig();
        if (!config) {
            console.error(chalk.red('Not logged in. Run `pathmode login` first.'));
            process.exit(1);
        }

        const client = new PathmodeClient(config);

        // Resolve intent ID
        let intentId = options.intent;
        if (!intentId) {
            intentId = readIntentIdFromFile();
        }

        if (!intentId) {
            console.error(chalk.red('No intent ID found. Provide --intent <id> or ensure intent.md exists with an id in frontmatter.'));
            process.exit(1);
        }

        try {
            if (options.shipped) {
                console.log(chalk.gray(`Marking intent ${intentId} as shipped...`));
                await client.updateIntentStatus(intentId, 'shipped');
                console.log(chalk.green(`\u2705 Intent marked as shipped!`));
            }

            if (options.verified) {
                console.log(chalk.gray(`Marking intent ${intentId} as verified...`));
                await client.updateIntentStatus(intentId, 'verified');
                console.log(chalk.green(`\u2705 Intent marked as verified!`));
            }

            if (options.note) {
                console.log(chalk.gray('Logging implementation note...'));
                await client.logNote(intentId, options.note, 'cli');
                console.log(chalk.green(`\u2705 Note logged!`));
            }

            if (!options.shipped && !options.verified && !options.note) {
                console.log(chalk.yellow('No action specified. Use --shipped, --verified, or --note "..."'));
            }
        } catch (e: any) {
            console.error(chalk.red(`Failed: ${e.message}`));
            process.exit(1);
        }
    });

// ============================================================
// status — Show current intent status
// ============================================================

program
    .command('status')
    .description('Show workspace intents and their current status')
    .option('--filter <status>', 'Filter by status (draft, validated, approved, shipped, verified)')
    .action(async (options) => {
        const config = loadConfig();
        if (!config) {
            console.error(chalk.red('Not logged in. Run `pathmode login` first.'));
            process.exit(1);
        }

        const client = new PathmodeClient(config);

        try {
            const intents = await client.listIntents(options.filter);

            if (intents.length === 0) {
                console.log(chalk.yellow('No intents found.'));
                return;
            }

            console.log(chalk.cyan(`\n\ud83d\udccb Intents (${intents.length})\n`));

            const statusColors: Record<string, (s: string) => string> = {
                draft: chalk.gray,
                validated: chalk.yellow,
                approved: chalk.blue,
                shipped: chalk.green,
                verified: chalk.magenta,
            };

            for (const intent of intents) {
                const color = statusColors[intent.status] || chalk.white;
                const severity = intent.problemSeverity ? ` [${intent.problemSeverity}]` : '';
                console.log(`  ${color(`[${intent.status}]`)} ${intent.title || 'Untitled'}${severity}`);
                console.log(chalk.gray(`    ID: ${intent.id}`));
                if (intent.stageName) {
                    console.log(chalk.gray(`    Stage: ${intent.stageName}`));
                }
                console.log('');
            }
        } catch (e: any) {
            console.error(chalk.red(`Failed: ${e.message}`));
            process.exit(1);
        }
    });

// ============================================================
// Helpers
// ============================================================

/**
 * Write the Pathmode section into a CLAUDE.md / AGENTS.md style file, keeping everything the
 * team wrote around it. Returns false when only the generated time differs and the file was
 * left as it is. The merge is the MCP server's, so `pull` and `sync_context` cannot drift.
 */
function writePathmodeSection(filePath: string, pathmodeContent: string): boolean {
    const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
    const merged = mergePathmodeSection(existing, pathmodeContent);
    if (merged.action === 'unchanged') return false;
    writeWithBackup(filePath, merged.content);
    return true;
}

/** One file that cannot be written must not leave the ones after it out without a word. */
function eachFile() {
    const problems: string[] = [];
    const failed = (name: string, error: unknown) => {
        problems.push(name);
        const why = error instanceof Error ? error.message : String(error);
        console.error(chalk.red(why.startsWith(name) ? why : `${name}: ${why}`));
    };
    return {
        failed,
        /** `update` returns whether it changed the file, or why it left it alone. */
        async write(name: string, done: string, update: () => boolean | string | Promise<boolean | string>): Promise<void> {
            try {
                const result = await update();
                console.log(typeof result === 'string' ? chalk.yellow(`Skipped: ${name}. ${result}`) : chalk.green(`\u2705 ${result ? done : 'Already up to date'}: ${name}`));
            } catch (error) { failed(name, error); }
        },
        finish(): void {
            if (problems.length) throw new Error(`not updated: ${problems.join(', ')}.`);
        },
    };
}

/** .cursorrules is Pathmode's whole file. Returns false when only the generated time differs. */
function writeCursorRules(filePath: string, rules: string): boolean | string {
    // A link to CLAUDE.md or AGENTS.md is a common setup, and that file has a Pathmode section of its own.
    if (fs.lstatSync(filePath, { throwIfNoEntry: false })?.isSymbolicLink() && fs.existsSync(filePath)) {
        const target = path.basename(fs.realpathSync(filePath));
        if (/^(?:claude|agents|gemini)\.md$/i.test(target)) return `It is a link to ${target}, and replacing that file whole would remove your own text.`;
    }
    const withoutTime = (text: string) => text.replace(/^# Generated at .*$/m, '');
    if (fs.existsSync(filePath) && withoutTime(fs.readFileSync(filePath, 'utf-8')) === withoutTime(rules)) return false;
    writeWithBackup(filePath, rules);
    return true;
}

function writeWithBackup(filePath: string, content: string): void {
    const result = replaceWithBackup(filePath, content, writeRoot(process.cwd()));
    if (!result.ok) throw new Error(result.reason);
    if (result.backup) console.log(chalk.yellow(`The previous ${path.basename(filePath)} is saved at ${result.backup}`));
}

function printPlan(plan: IntentFilePlan): void {
    for (const line of describePlan(plan)) console.log(chalk.yellow(line));
}

function stopForIntentFile(plan: IntentFilePlan): never {
    console.error(chalk.red('\nNothing was changed.'));
    for (const line of describePlan(plan)) console.error(chalk.yellow(line));
    process.exit(1);
}

/** Write intent.md as planned and say what was kept and removed (intent-file.ts). */
function applyIntentPlan(file: string, plan: IntentFilePlan, root: string): void {
    if (plan.kind === 'refused') stopForIntentFile(plan);
    const result = writeIntentFile(file, plan, root);
    if (!result.ok) throw new Error(result.reason);
    console.log(chalk.green(`\u2705 ${plan.kind === 'create' ? 'Written' : plan.kind === 'unchanged' ? 'Already up to date' : 'Updated'}: intent.md`));
    printPlan(plan);
    if (result.backup) console.log(chalk.yellow(`The previous intent.md is saved at ${result.backup}`));
}

/**
 * Read the intent ID from a local intent.md file.
 */
function readIntentIdFromFile(): string | null {
    const intentPath = path.join(process.cwd(), 'intent.md');
    if (!fs.existsSync(intentPath)) return null;

    try {
        const content = fs.readFileSync(intentPath, 'utf-8');
        const { data } = parseFrontmatter(content);
        return data.id || null;
    } catch {
        return null;
    }
}

// ============================================================
// Execution
// ============================================================

if (isGitHubAction) {
    const file = process.env.INPUT_FILE || 'intent.md';
    console.log(`[IntentSpec] Running in GitHub Actions. Validating: ${file}`);
    validateIntent(file).catch(err => {
        console.error(err);
        process.exit(1);
    });
} else {
    program.parse(process.argv);
}
