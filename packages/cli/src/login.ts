import chalk from 'chalk';
import { PathmodeApiError, PathmodeClient, saveConfig, type ConnectionVerification } from './api-client';

/**
 * Test a key against the verify endpoint and save it only once it is confirmed.
 * Returns false, having written nothing, when the key cannot be confirmed.
 *
 * Login used to save the key even when the check failed ("Saving config anyway"),
 * so a rejected key became the config every later command 401'd on. A key is saved
 * only when the server has said which workspace it belongs to, and that verified id is
 * what gets saved: the key decides the workspace, not what was typed at the prompt.
 */
export async function verifyAndSaveLogin(
    { apiKey, apiUrl, workspaceId: typedWorkspaceId }: { apiKey: string; apiUrl: string; workspaceId?: string },
): Promise<boolean> {
    console.log(chalk.gray('\nTesting connection...'));

    let verified: ConnectionVerification;
    try {
        verified = await new PathmodeClient({ apiKey, apiUrl, workspaceId: typedWorkspaceId || '' }).verifyConnection();
    } catch (e: any) {
        if (e instanceof PathmodeApiError && (e.status === 401 || e.status === 403)) {
            console.error(chalk.red('Invalid or expired API key.'));
            console.log(chalk.gray(`Get a new key from ${apiUrl} → Settings → API Keys`));
        } else if (e.cause?.code === 'ENOTFOUND' || e.cause?.code === 'ECONNREFUSED') {
            console.error(chalk.red(`Could not reach ${apiUrl}. Check your internet connection.`));
        } else {
            console.error(chalk.red(`Connection failed: ${e.message}`));
        }
        console.log(chalk.yellow('Nothing was saved. Run `pathmode login` again once the key checks out.'));
        return false;
    }

    console.log(chalk.green(`✅ Connected to workspace: ${verified.name ?? verified.workspaceId}`));
    if (typedWorkspaceId && typedWorkspaceId !== verified.workspaceId) {
        console.log(chalk.yellow(`This key belongs to workspace ${verified.workspaceId}, not ${typedWorkspaceId}. Saving ${verified.workspaceId}.`));
    }

    try {
        saveConfig({ apiKey, apiUrl, workspaceId: verified.workspaceId });
    } catch (e: any) {
        console.error(chalk.red(`Could not save ~/.pathmode/config.json: ${e.message}`));
        return false;
    }
    console.log(chalk.green('Configuration saved to ~/.pathmode/config.json'));
    return true;
}
