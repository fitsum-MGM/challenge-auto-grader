import { cpSync, existsSync, mkdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

const HARNESS_STAGE_DIR_NAME = '_harness';

/**
 * Copy a challenge harness directory into SANDBOX_ROOT so sandbox.runWithServer
 * accepts it as a validated workspaceDir without referencing paths outside root.
 */
export function stageHarnessDir(
  sourceDir: string,
  sandboxRoot: string,
  runnerName: string,
): string {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`Harness source directory does not exist: ${sourceDir}`);
  }

  const realRoot = realpathSync(sandboxRoot);
  const stagedDir = join(realRoot, HARNESS_STAGE_DIR_NAME, runnerName);

  rmSync(stagedDir, { recursive: true, force: true });
  mkdirSync(dirname(stagedDir), { recursive: true });
  cpSync(sourceDir, stagedDir, { recursive: true, dereference: true });

  return stagedDir;
}
